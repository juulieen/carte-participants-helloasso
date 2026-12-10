# Bibliothèques servies avec la page

- `xlsx.mini.min.js` : [SheetJS Community Edition](https://sheetjs.com/) 0.20.3, version « mini »
  (lecture des `.xlsx`), téléchargée depuis `https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.mini.min.js`.
  Licence Apache 2.0 : `LICENSE-sheetjs.txt`. Chargée seulement quand on dépose un fichier Excel.
- `topojson-client.min.js` : [topojson-client](https://github.com/topojson/topojson-client) 3.1.0,
  téléchargée depuis `https://cdn.jsdelivr.net/npm/topojson-client@3.1.0/dist/topojson-client.min.js`.
  Licence ISC : `LICENSE-topojson-client.txt`. Lit les contours de `../data/contours/`.

La police Archivo (`../fonts/`) vient de Google Fonts, sous licence SIL OFL (`../fonts/OFL.txt`).
Les servir avec la page évite d'envoyer quoi que ce soit à un service tiers à l'ouverture.
