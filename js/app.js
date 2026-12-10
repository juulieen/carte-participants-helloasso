/*
 * Carte des participants — interface : fichier, carte, classements, exports.
 * La logique de lecture et de résolution est dans resolve.js (testée sous Node).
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
  const GEOCODER = 'https://data.geopf.fr/geocodage';
  const FIELDS = 'nom,code,centre,codeDepartement,population';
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
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const slug = s => R.norm(s).replace(/ /g, '-').slice(0, 60) || 'carte-participants';
  const deptLabel = code => (R.DEPARTEMENTS[code] ? R.DEPARTEMENTS[code] + ' (' + code + ')' : code ? 'Département ' + code : 'Département inconnu');
  const animate = () => (motion.matches ? 0 : 900);

  async function getJSON(url, opts) {
    const tries = (opts && opts.tries) || 3;
    let last = null;
    for (let i = 0; i < tries; i++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 12000);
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

  const geoApi = {
    postcode: cp => getJSON(`${GEO_API}/communes?codePostal=${encodeURIComponent(cp)}&fields=${FIELDS}&format=json`),
    name: n => getJSON(`${GEO_API}/communes?nom=${encodeURIComponent(n)}&fields=${FIELDS}&boost=population&limit=20&format=json`),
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

  function showAlert(message) {
    const el = $('alerte');
    el.textContent = message;
    el.hidden = false;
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
    if (!map) return;
    if (CUSTOM_STYLE) { installLayers(); return; }
    map.setStyle(styleUrl(), { diff: false });
  }

  function palette() {
    const cs = getComputedStyle(document.documentElement);
    const v = name => cs.getPropertyValue(name).trim();
    return { paper: v('--paper'), surface: v('--surface'), ink: v('--ink'), muted: v('--muted'), accent: v('--accent'), accentInk: v('--accent-ink'), signal: v('--signal') };
  }

  /* ------------------------------------------------------------ carte */

  let map = null;

  // Rayon des bulles : surface proportionnelle à l'effectif, un peu plus grande quand on zoome.
  const RADIUS_STOPS = [[4, 2.5, 1.9], [9, 3.5, 2.9], [13, 5, 4.2]];
  function radiusExpr(prop) {
    const expr = ['interpolate', ['linear'], ['zoom']];
    for (const [z, a, b] of RADIUS_STOPS) expr.push(z, ['+', a, ['*', b, ['sqrt', ['get', prop]]]]);
    return expr;
  }
  function radiusAt(zoom, n) {
    const s = RADIUS_STOPS;
    const at = ([, a, b]) => a + b * Math.sqrt(n);
    if (zoom <= s[0][0]) return at(s[0]);
    for (let i = 1; i < s.length; i++) {
      if (zoom <= s[i][0]) {
        const t = (zoom - s[i - 1][0]) / (s[i][0] - s[i - 1][0]);
        return at(s[i - 1]) + t * (at(s[i]) - at(s[i - 1]));
      }
    }
    return at(s[s.length - 1]);
  }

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
      customAttribution: 'Communes : <a href="https://geo.api.gouv.fr/" rel="noopener">API Géo</a>',
    }), 'bottom-right');
    map.on('style.load', installLayers);
    map.on('error', e => console.warn('[carte]', e && e.error ? e.error.message : e));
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

  function installLayers() {
    if (!map) return;
    const c = palette();
    const fonts = styleFonts();
    for (const id of ['lieu-nom', 'lieu', 'noms', 'bulles-n', 'bulles', 'amas-n', 'amas', 'liens']) {
      if (map.getLayer(id)) map.removeLayer(id);
    }
    for (const id of ['communes', 'liens', 'lieu']) if (map.getSource(id)) map.removeSource(id);
    if (map.hasImage('lieu-epingle')) map.removeImage('lieu-epingle');
    map.addImage('lieu-epingle', pinImage(c), { pixelRatio: 2 });

    map.addSource('communes', {
      type: 'geojson',
      data: communesGeoJSON(),
      cluster: true,
      clusterRadius: 44,
      clusterMaxZoom: 7,
      clusterProperties: { total: ['+', ['get', 'count']] },
    });
    map.addSource('liens', { type: 'geojson', data: arcsGeoJSON() });
    map.addSource('lieu', { type: 'geojson', data: venueGeoJSON() });

    map.addLayer({
      id: 'liens', type: 'line', source: 'liens',
      layout: { 'line-cap': 'round', visibility: $('arcs').checked ? 'visible' : 'none' },
      paint: {
        'line-color': c.ink,
        'line-opacity': ['interpolate', ['linear'], ['get', 'count'], 1, 0.18, 20, 0.4],
        'line-width': ['interpolate', ['linear'], ['get', 'count'], 1, 0.6, 10, 1.6, 60, 3.2],
      },
    });
    map.addLayer({
      id: 'amas', type: 'circle', source: 'communes', filter: ['has', 'point_count'],
      paint: {
        'circle-radius': radiusExpr('total'),
        'circle-color': c.accent,
        'circle-opacity': 0.88,
        'circle-stroke-color': c.paper,
        'circle-stroke-width': 1.5,
      },
    });
    map.addLayer({
      id: 'amas-n', type: 'symbol', source: 'communes', filter: ['has', 'point_count'],
      layout: {
        'text-field': ['to-string', ['get', 'total']],
        'text-font': fonts.bold,
        'text-size': ['interpolate', ['linear'], ['get', 'total'], 2, 11, 50, 13, 300, 16],
        'text-allow-overlap': true,
      },
      paint: { 'text-color': c.accentInk, 'text-halo-color': c.accent, 'text-halo-width': 1.2 },
    });
    map.addLayer({
      id: 'bulles', type: 'circle', source: 'communes', filter: ['!', ['has', 'point_count']],
      paint: {
        'circle-radius': radiusExpr('count'),
        'circle-color': c.accent,
        'circle-opacity': ['case', ['get', 'secteur'], 0.32, 0.85],
        'circle-stroke-color': ['case', ['get', 'secteur'], c.accent, c.paper],
        'circle-stroke-width': ['case', ['get', 'secteur'], 1.8, 1.2],
      },
    });
    map.addLayer({
      id: 'bulles-n', type: 'symbol', source: 'communes',
      filter: ['all', ['!', ['has', 'point_count']], ['>=', ['get', 'count'], 5]],
      layout: { 'text-field': ['to-string', ['get', 'count']], 'text-font': fonts.bold, 'text-size': 11, 'text-allow-overlap': true },
      paint: { 'text-color': ['case', ['get', 'secteur'], c.ink, c.accentInk] },
    });
    map.addLayer({
      id: 'noms', type: 'symbol', source: 'communes', minzoom: 7,
      filter: ['!', ['has', 'point_count']],
      layout: {
        'text-field': ['get', 'nom'],
        'text-font': fonts.regular,
        'text-size': ['interpolate', ['linear'], ['get', 'count'], 1, 11, 30, 13],
        'text-variable-anchor': ['left', 'right', 'top', 'bottom'],
        'text-radial-offset': ['+', 0.6, ['*', 0.18, ['sqrt', ['get', 'count']]]],
        'text-justify': 'auto',
        'symbol-sort-key': ['-', ['get', 'count']],
        'text-optional': true,
      },
      paint: { 'text-color': c.ink, 'text-halo-color': c.paper, 'text-halo-width': 1.6 },
    });
    map.addLayer({
      id: 'lieu', type: 'symbol', source: 'lieu',
      layout: { 'icon-image': 'lieu-epingle', 'icon-anchor': 'bottom', 'icon-allow-overlap': true, 'icon-ignore-placement': true },
    });
    map.addLayer({
      id: 'lieu-nom', type: 'symbol', source: 'lieu', minzoom: 10,
      layout: {
        'text-field': ['get', 'nom'], 'text-font': fonts.bold, 'text-size': 12,
        'text-anchor': 'bottom', 'text-offset': [0, -2.7], 'text-allow-overlap': true, 'text-max-width': 14,
      },
      paint: { 'text-color': c.ink, 'text-halo-color': c.paper, 'text-halo-width': 2 },
    });
    // L'épingle passe au-dessus des bulles mais sous leurs effectifs : sa pointe
    // marque le lieu, sa tête dépasse au-dessus de la bulle, le chiffre reste lisible.
    map.moveLayer('bulles', 'amas-n');
    map.moveLayer('lieu', 'amas-n');
    if (!CUSTOM_STYLE) frenchLabels();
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

  /** Noms de lieux du fond de carte en français quand les tuiles le permettent. */
  function frenchLabels() {
    const mine = new Set(['amas-n', 'bulles-n', 'noms', 'lieu-nom']);
    for (const layer of map.getStyle().layers || []) {
      if (layer.type !== 'symbol' || mine.has(layer.id)) continue;
      const tf = layer.layout && layer.layout['text-field'];
      if (tf && /name/.test(JSON.stringify(tf))) {
        map.setLayoutProperty(layer.id, 'text-field', ['coalesce', ['get', 'name:fr'], ['get', 'name']]);
      }
    }
  }

  function refreshMap() {
    if (!map || !map.getSource('communes')) return;
    map.getSource('communes').setData(communesGeoJSON());
    map.getSource('liens').setData(arcsGeoJSON());
    map.getSource('lieu').setData(venueGeoJSON());
    if (map.getLayer('liens')) map.setLayoutProperty('liens', 'visibility', $('arcs').checked ? 'visible' : 'none');
    renderLegend();
  }

  function communesGeoJSON() {
    const s = state.summary;
    if (!s) return EMPTY;
    return {
      type: 'FeatureCollection',
      features: s.communes.map(c => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [c.lng, c.lat] },
        properties: { id: c.id, nom: c.nom, dept: c.dept, count: c.count, secteur: !!c.communes, liste: c.communes ? c.communes.join(', ') : '' },
      })),
    };
  }

  /** Arc courbe d'une commune vers le lieu (courbe de Bézier quadratique). */
  function arc(a, b) {
    const k = Math.cos(((a[1] + b[1]) / 2) * Math.PI / 180);
    const ax = a[0] * k, bx = b[0] * k, ay = a[1], by = b[1];
    const cx = (ax + bx) / 2 - (by - ay) * 0.2, cy = (ay + by) / 2 + (bx - ax) * 0.2;
    const pts = [];
    for (let i = 0; i <= 24; i++) {
      const t = i / 24, u = 1 - t;
      pts.push([(u * u * ax + 2 * u * t * cx + t * t * bx) / k, u * u * ay + 2 * u * t * cy + t * t * by]);
    }
    return pts;
  }

  function arcsGeoJSON() {
    const s = state.summary, v = state.venue;
    if (!s || !v) return EMPTY;
    return {
      type: 'FeatureCollection',
      features: s.communes
        .filter(c => R.haversineKm(c, v) > 1)
        .map(c => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: arc([c.lng, c.lat], [v.lng, v.lat]) }, properties: { count: c.count } })),
    };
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
      padding: small ? { top: 30, right: 50, bottom: 70, left: 24 } : { top: 50, right: 70, bottom: 110, left: 50 },
      maxZoom: 10,
      duration: animate(),
    });
  }

  /* ---------- infobulles, clics */

  let popup = null;
  let pinned = false; // infobulle ouverte depuis un classement : le survol ne la remplace pas

  function popupHTML(props) {
    const s = state.summary;
    if (props.point_count) {
      return `<strong>${fmt(props.total)} participants</strong><span>dans ${fmt(props.point_count)} communes proches</span><span class="popup__hint">Clique pour les séparer</span>`;
    }
    const pct = s && s.located ? Math.round((100 * props.count) / s.located) : 0;
    const km = state.venue ? R.haversineKm(state.venue, communeById(props.id) || { lng: 0, lat: 0 }) : null;
    const lines = [
      `<strong>${esc(props.nom)}</strong>`,
      `<span>${fmt(props.count)} ${plural(props.count, 'participant', 'participants')}${pct ? `, ${pct} %` : ''}</span>`,
    ];
    if (props.secteur) {
      lines.push(`<span>Commune non précisée. Communes de ce code postal : ${esc(props.liste)}.</span>`);
    } else {
      lines.push(`<span>${esc(deptLabel(props.dept))}</span>`);
    }
    if (km != null) lines.push(`<span>À ${fmt(km)} km du lieu</span>`);
    return lines.join('');
  }

  function openPopup(lngLat, props) {
    if (!popup) popup = new maplibregl.Popup({ closeButton: false, offset: 12, maxWidth: '280px', className: 'popup' });
    popup.setLngLat(lngLat).setHTML(popupHTML(props)).addTo(map);
  }

  function communeById(id) {
    return state.summary && state.summary.communes.find(c => c.id === id);
  }

  function bindMapEvents() {
    for (const layer of ['bulles', 'amas']) {
      map.on('mouseenter', layer, () => { if (!state.picking) map.getCanvas().style.cursor = 'pointer'; });
      map.on('mouseleave', layer, () => {
        if (!state.picking) map.getCanvas().style.cursor = '';
        if (popup && !pinned) popup.remove();
      });
      map.on('mousemove', layer, e => {
        if (state.picking || pinned) return;
        const f = e.features[0];
        openPopup(f.geometry.coordinates, f.properties);
      });
    }
    map.on('click', 'bulles', e => {
      if (state.picking) return;
      const f = e.features[0];
      openPopup(f.geometry.coordinates, f.properties);
    });
    map.on('click', 'amas', async e => {
      if (state.picking) return;
      const f = e.features[0];
      try {
        const zoom = await map.getSource('communes').getClusterExpansionZoom(f.properties.cluster_id);
        map.easeTo({ center: f.geometry.coordinates, zoom: zoom + 0.2, duration: animate() });
      } catch (err) {
        map.easeTo({ center: f.geometry.coordinates, zoom: map.getZoom() + 2, duration: animate() });
      }
    });
    map.on('click', e => {
      if (!state.picking) return;
      stopPicking();
      placeVenueAt(e.lngLat.lng, e.lngLat.lat);
    });
  }

  /* ------------------------------------------------------------ légende */

  function niceValues(max) {
    const nice = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000];
    const top = nice.filter(v => v <= Math.max(1, max)).pop();
    const mid = nice.filter(v => v <= top / 3).pop();
    return [...new Set([1, mid || 1, top])].filter(v => v <= top);
  }

  function legendValues() {
    const s = state.summary;
    if (!s || !s.communes.length) return [];
    // Les amas additionnent les communes : on prend le plus gros effectif visible.
    let max = s.communes[0].count;
    if (map && map.getZoom() < 8 && map.getLayer('amas')) {
      const rendered = map.queryRenderedFeatures({ layers: ['amas'] });
      for (const f of rendered) max = Math.max(max, f.properties.total || 0);
    }
    return niceValues(max);
  }

  /**
   * Cercles emboîtés posés sur leur base, chacun relié à son effectif.
   * Les étiquettes sont écartées d'au moins 12 px pour rester lisibles.
   */
  function legendGeometry(zoom) {
    const values = legendValues();
    const radii = values.map(v => radiusAt(zoom, v));
    const rMax = Math.max(...radii, 1);
    const gap = 12;
    const items = values.map((value, i) => ({ value, r: radii[i] }));
    // Du plus petit au plus grand : chaque étiquette au moins `gap` au-dessus de la précédente.
    const base = rMax * 2 + 1;
    let prev = Infinity;
    for (const it of items) {
      it.cy = base - it.r;
      it.ty = Math.min(it.cy - it.r, prev - gap);
      prev = it.ty;
    }
    const top = Math.min(0, ...items.map(it => it.ty - 6));
    for (const it of items) { it.cy -= top; it.ty -= top; it.cx = rMax + 1; it.x1 = rMax * 2 + 4; it.x2 = rMax * 2 + 12; }
    return { items: items.slice().reverse(), w: rMax * 2 + 44, h: base - top + 1 };
  }

  function renderLegend() {
    const el = $('legende');
    const s = state.summary;
    if (!s || !s.communes.length || !map) { el.hidden = true; return; }
    const lg = legendGeometry(map.getZoom());
    const w = lg.w, h = lg.h;
    const circles = lg.items.map(it =>
      `<circle cx="${it.cx}" cy="${it.cy}" r="${it.r}" />` +
      `<polyline points="${it.cx},${it.cy - it.r} ${it.x1},${it.cy - it.r} ${it.x2},${it.ty}" />` +
      `<text x="${it.x2 + 3}" y="${it.ty + 4}">${fmt(it.value)}</text>`).join('');
    const hasSector = s.communes.some(c => c.communes);
    el.innerHTML =
      `<p class="legend__title">Participants par commune</p>` +
      `<svg class="legend__sizes" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true">${circles}</svg>` +
      (hasSector ? `<p class="legend__item"><span class="swatch swatch--sector" aria-hidden="true"></span>Secteur : code postal partagé, commune non précisée</p>` : '') +
      (state.venue ? `<p class="legend__item"><svg class="swatch swatch--venue" viewBox="0 0 22 30" aria-hidden="true"><path d="M11 28.5C9.5 21 2.5 17 2.5 10a8.5 8.5 0 0 1 17 0c0 7-7 11-8.5 18.5z"/><circle cx="11" cy="10" r="3"/></svg><span>Lieu de l'événement${state.venue.name ? ' : ' + esc(state.venue.name) : ''}</span></p>` : '');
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
      const index = rows.findIndex(r => r.some(v => v.trim()));
      openColumnDialog(index, null, true);
      return;
    }
    state.header = header;
    await resolveRows();
  }

  async function resolveRows() {
    const { rows, header } = state;
    state.regs = R.extractRegs(rows, header.index, header.columns);
    if (!state.regs.length) { showAlert("Aucune ligne de participant sous l'en-tête de ce fichier."); return; }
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
  }

  async function retryNetwork() {
    for (const m of [geoCache.cp, geoCache.name]) for (const [k, v] of m) if (v === null) m.delete(k);
    await resolveRows();
  }

  function openShare(obj) {
    const shared = R.fromShare(obj);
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
    const nCommunes = s.communes.filter(c => !c.communes).length;
    const sectors = s.communes.filter(c => c.communes);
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
      tag: c.communes ? 'code postal partagé' : c.dept,
      label: `${c.nom}, ${c.communes ? 'secteur de code postal' : deptLabel(c.dept)} : ${c.count} ${plural(c.count, 'participant', 'participants')}`,
    }), 10);
    renderRanking('depts', depts.map(d => ({ ...d, id: d.code })), d => ({
      name: d.nom || 'Département ' + d.code,
      code: d.code,
      label: `${deptLabel(d.code)} : ${d.count} ${plural(d.count, 'participant', 'participants')}`,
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

  function focusRankingItem(kind, id) {
    if (!map) return;
    if (kind === 'communes') {
      const c = communeById(id);
      if (!c) return;
      map.easeTo({ center: [c.lng, c.lat], zoom: Math.max(map.getZoom(), 9.5), duration: animate() });
      map.once('moveend', () => {
        openPopup([c.lng, c.lat], { id: c.id, nom: c.nom, dept: c.dept, count: c.count, secteur: !!c.communes, liste: (c.communes || []).join(', ') });
        pinned = true;
        popup.once('close', () => { pinned = false; });
      });
    } else {
      const pts = state.summary.communes.filter(c => c.dept === id);
      if (!pts.length) return;
      const xs = pts.map(c => c.lng), ys = pts.map(c => c.lat);
      map.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], { padding: 80, maxZoom: 10, duration: animate() });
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
      : "Facultatif : place-le pour tracer les liens et connaître les distances.";
    $('lieu-retirer').hidden = !v;
    $('arcs-option').hidden = !v;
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
    if (popup) popup.remove();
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
    return text || 'Communes : API Géo';
  }

  async function exportPNG() {
    if (!map || !state.summary) return;
    const btn = $('export-png');
    btn.disabled = true;
    try {
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      // Attendre que les tuiles soient dessinées (sans bloquer si le réseau traîne).
      await Promise.race([new Promise(resolve => { map.once('idle', resolve); map.triggerRepaint(); }), sleep(4000)]);
      const src = map.getCanvas();
      const ratio = src.width / src.clientWidth;
      const c = palette();
      const s = state.summary;
      const depts = R.departements(s.communes);
      const nCommunes = s.communes.filter(x => !x.communes).length;
      const W = src.width;
      const pad = 20 * ratio;
      const band = 96 * ratio;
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
      // Légende des tailles, à droite
      const lg = legendGeometry(map.getZoom());
      const k = Math.min(ratio, (band - pad) / Math.max(lg.h, 1)); // tient dans la bande
      const lx = W - pad - lg.w * k, ly = src.height + band - pad * 0.6 - lg.h * k;
      ctx.strokeStyle = c.ink;
      ctx.lineWidth = Math.max(1, k);
      font(500, 11 * k / ratio);
      for (const it of lg.items) {
        ctx.globalAlpha = 0.85;
        ctx.fillStyle = c.accent;
        ctx.beginPath(); ctx.arc(lx + it.cx * k, ly + it.cy * k, it.r * k, 0, Math.PI * 2); ctx.fill();
        ctx.globalAlpha = 1;
        ctx.beginPath(); ctx.arc(lx + it.cx * k, ly + it.cy * k, it.r * k, 0, Math.PI * 2); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(lx + it.cx * k, ly + (it.cy - it.r) * k); ctx.lineTo(lx + it.x2 * k, ly + it.ty * k); ctx.stroke();
        ctx.fillStyle = c.ink;
        ctx.fillText(fmt(it.value), lx + (it.x2 + 3) * k, ly + (it.ty + 4) * k);
      }
      // Titre et chiffres, à gauche
      const maxText = lx - pad * 2;
      ctx.textBaseline = 'alphabetic';
      const fit = (text, x, y) => {
        let t = text;
        while (ctx.measureText(t).width > maxText && t.length > 4) t = t.slice(0, -2) + '…';
        ctx.fillText(t, x, y);
      };
      ctx.fillStyle = c.ink;
      font(780, 26, 'condensed');
      fit(state.title || "D'où viennent les participants", pad, src.height + 36 * ratio);
      font(400, 14);
      const line = `${fmt(s.participants)} participants, venant de ${fmt(nCommunes)} ${plural(nCommunes, 'commune', 'communes')} et de ${fmt(depts.length)} ${plural(depts.length, 'département', 'départements')}.` +
        (state.venue && state.venue.name ? ` Lieu : ${state.venue.name}.` : '');
      fit(line, pad, src.height + 60 * ratio);
      ctx.fillStyle = c.muted;
      font(400, 10);
      fit(attributionText(), pad, src.height + band - pad + 2 * ratio);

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

  function reset() {
    stopPicking();
    hideAlert();
    Object.assign(state, {
      mode: 'vide', fileName: '', rows: null, header: null, regs: [], results: [], summary: null, sharedMeta: null, venue: null,
      showAll: { communes: false, depts: false },
    });
    setTitle('');
    if (popup) popup.remove();
    renderVenue();
    refreshMap();
    $('legende').hidden = true;
    $('fichier').value = '';
    setView('accueil');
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
    $('arcs').addEventListener('change', refreshMap);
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
  const shared = httpUrl(params.get('data'));
  if (shared) loadSharedUrl(shared);
  else if (params.has('demo')) runDemo();
})();
