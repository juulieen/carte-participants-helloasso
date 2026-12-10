# Carte des participants HelloAsso

Dépose l'export HelloAsso de ton événement, vois d'où viennent tes participants.

**Démo en ligne : https://juulieen.github.io/carte-participants-helloasso/**
(bouton « Essayer avec des données de démonstration », ou directement [`?demo`](https://juulieen.github.io/carte-participants-helloasso/?demo))

![Carte de démonstration : 180 participants inventés autour de Valence, communes teintées selon leur effectif, secteurs de code postal hachurés](docs/apercu.png)

> Outil libre et **non officiel**, sans aucun lien avec HelloAsso. Il lit simplement
> le fichier d'export que HelloAsso te donne.

## À quoi ça sert

Pour une association, un club, l'organisation d'une course, d'un festival ou d'un
loto qui vend ses billets ou ses inscriptions sur HelloAsso :

- une **carte épurée** où chaque territoire est teinté selon son nombre de
  participants : départements, puis intercommunalités, puis communes quand on zoome ;
- les **chiffres clés** : participants, communes, départements, part localisée ;
- les **classements** des communes et des départements ;
- si tu places le **lieu de l'événement** : la distance du plus lointain et la
  distance médiane ;
- une **image PNG** prête à publier, et une **carte partageable** (JSON) qui ne contient
  que des communes et des effectifs.

C'est une page web statique : pas de serveur, pas de compte, pas d'installation.

## Exporter depuis HelloAsso

1. Dans ton espace HelloAsso, ouvre l'événement (ou la campagne d'adhésion).
2. Va dans l'onglet des participants (ou des adhérents).
3. Clique sur **Exporter**, en Excel (`.xlsx`) ou en CSV.
4. Dépose le fichier tel quel sur la page.

La carte a besoin d'un **code postal** ou d'une **ville** par participant. Les
colonnes sont reconnues automatiquement (séparateur `;` ou `,`, UTF-8 ou fichier
réenregistré par Excel), quelle que soit la façon dont ton formulaire pose la question :

| Ce que demande le formulaire | Ce que fait l'outil |
| --- | --- |
| un champ « Code postal » seul | la commune vient du code postal (secteur s'il est partagé) |
| un champ unique « Ville/Code postal » (« 86000 Poitiers », « Poitiers 86000 ») | le code postal et la ville sont lus dans le même champ, dans les deux ordres |
| une « Ville » seule | la commune est cherchée par son nom exact |
| rien, sauf l'adresse du payeur | l'adresse, le code postal et la ville du payeur servent à défaut |
| rien du tout | un message explique pourquoi aucune carte n'est possible, au lieu d'une carte vide |

Si la détection échoue, tu peux choisir les colonnes à la main. Si ton formulaire ne
demande rien de tout cela, ajoute un champ « Code postal » pour tes prochaines
inscriptions.

## Lire la carte

**Jamais de point : la commune est l'unité la plus fine.** Aucun participant n'est
dessiné à un endroit précis, à aucun niveau de zoom ; on ne voit que des territoires
teintés et leur effectif.

| Échelle | Territoires teintés |
| --- | --- |
| France entière | les **départements** |
| une région (zoom 6,5 et plus) | les **intercommunalités** (EPCI) |
| un département (zoom 8,5 et plus) | les **communes** |

- La légende dit quel niveau est affiché (« par département », « par
  intercommunalité », « par commune ») et donne ses classes de couleur.
- Cliquer sur un département ou une intercommunalité zoome au niveau suivant. Au
  survol, une infobulle donne le nom et l'effectif ; sur un écran tactile, un premier
  toucher montre l'infobulle, un second zoome.
- **Classes de couleur** : 5 classes en progression géométrique entre le plus petit et
  le plus grand effectif du niveau affiché, arrondies à des nombres ronds (1, 2, 3, 5,
  10, 15, 20, 30, 50, 100…). Elles sont calculées sur tous les territoires du niveau,
  donc restent les mêmes tant qu'on y reste, que l'événement compte 30 ou 3 000
  participants. Avec 5 effectifs différents ou moins, une classe par effectif. Une
  classe peut rester vide : un seul gros territoire garde la teinte la plus foncée.
- **Secteurs** : au niveau commune, toutes les communes d'un code postal partagé dont
  la commune n'est pas écrite reçoivent une même teinte pâle hachurée, avec
  l'infobulle « Secteur 26800 : 8 participants dont la commune n'est pas précisée ».
  Une commune du secteur qui a aussi ses propres participants garde sa teinte, et son
  infobulle cite le secteur. Au niveau intercommunalité, **un secteur compte en entier
  pour l'EPCI qui réunit le plus d'habitants de ses communes** (à égalité, le plus
  petit code SIREN), même si sa commune la plus peuplée est dans un autre EPCI. Au
  niveau département, la règle est la même.
- Tout ce qu'il faut pour trouver les communes et les dessiner est servi avec la page :
  l'index des 35 000 communes (`data/communes.json`, chargé pendant que tu cherches
  ton fichier) et les contours, un fichier par département, chargés seulement pour
  les départements qui servent. La carte s'affiche en moins d'une seconde et ses
  contours en deux ou trois. L'API Géo ne sert plus qu'en secours, si un fichier
  manque.

## Ce qui reste privé, ce qui part

Le fichier est lu **dans ton navigateur** et n'est envoyé nulle part.

| Donnée | Où elle va |
| --- | --- |
| Noms, e-mails, téléphones, adresses, dates de naissance | Nulle part : ils restent dans la page |
| Codes postaux, noms de commune | Nulle part : les communes sont cherchées dans l'index servi avec la page |
| Codes des communes trouvées et de leurs intercommunalités | Nulle part en temps normal ; [API Géo](https://geo.api.gouv.fr/) de l'État seulement si un fichier de l'index ou des contours n'a pas pu se charger |
| Adresse tapée dans « Lieu de l'événement » | [Géoplateforme de l'IGN](https://geoservices.ign.fr/documentation/services/services-geoplateforme/geocodage), seulement si tu utilises la recherche |
| Rien de tes données | Fond de carte [OpenFreeMap](https://openfreemap.org/), bibliothèque [MapLibre](https://maplibre.org/) via jsDelivr |

En secours, les requêtes à l'API Géo ne contiennent qu'un code postal, un nom ou un
code de commune ou d'intercommunalité, sans rien qui relie ces valeurs à une
personne. La police, l'index des communes, les contours et la lecture des fichiers
Excel ([SheetJS](https://sheetjs.com/)) sont servis avec la page.

Le JSON exporté ne contient que les communes, leurs codes, leurs coordonnées (centre
de la commune) et leurs effectifs. Attention tout de même : dans un petit village,
« 1 participant » peut suffire à reconnaître quelqu'un. Garde-le en tête avant de
publier.

## Comment les communes sont trouvées

- **Code postal à une seule commune** : c'est elle.
- **Code postal partagé** (26120 couvre Chabeuil, Montélier, Malissard…) : on lit le
  nom de commune écrit dans la ville ou l'adresse, y compris abrégé (« Tournon » pour
  Tournon-sur-Rhône) ou avec une petite faute de frappe, mais seulement parmi les
  communes de ce code postal.
- **Code postal partagé, commune non écrite** : le participant compte dans un
  **« Secteur 26120 »**, qui garde la liste des communes du code postal (noms et codes
  INSEE). Jamais la plus peuplée par défaut. Son centre, pour les distances, est le
  barycentre de ces communes pondéré par leur population.
- **Ville sans code postal** : seulement si le nom correspond **exactement** à une
  commune (sinon « Bellevue », un lieu-dit, deviendrait une commune de Haute-Garonne).
  Entre homonymes, celui du département principal de l'événement, puis le plus peuplé.
- **Code postal à 4 chiffres** (Excel a mangé le zéro : `7500` pour `07500`) : complété
  seulement si la ville écrite le confirme (« 1000 Bruxelles » ne devient pas
  Bourg-en-Bresse).
- **Liste d'attente** : les lignes dont le tarif (colonne « Tarif », « Formule »,
  « Billet »…) contient « attente » sont exclues, et la page le dit. Une case permet de
  les réintégrer. Même chose pour les commandes annulées ou remboursées.

La partie « Lecture du fichier » de la page montre les colonnes utilisées, les
exclusions et la liste des lignes non localisées, pour les corriger à la source.

## Partager une carte

- **Image** : bouton « Image de la carte (PNG) », avec le titre, les chiffres, la
  légende et les crédits.
- **Carte partageable** : bouton « Carte partageable (JSON) ». Dépose ce fichier sur
  la page pour retrouver la même carte sans le fichier d'origine, ou publie-le quelque
  part (dépôt GitHub, gist…) et partage le lien
  `https://juulieen.github.io/carte-participants-helloasso/?data=<adresse du JSON>`
  (le serveur qui héberge le JSON doit autoriser CORS, ce que fait GitHub).

Format du JSON (version 2) : pour chaque commune, `id`, `nom`, `dept`, `insee` (code
INSEE de la commune), `epci` (code SIREN de son intercommunalité, vide pour les
quelques communes qui n'en ont pas), `lng`/`lat` (centre) et `count` ; pour un
secteur, `id` vaut `cp:26120`, `insee` est la liste des codes de ses communes, dans
l'ordre de `communes` (leurs noms), et `epci` celui qui réunit le plus d'habitants.
Suivent les totaux par département (`departements`) et par intercommunalité
(`epcis`). Les cartes de version 1 se rechargent toujours : la page retrouve les
codes manquants avec les contours.

Autres paramètres d'adresse :

| Paramètre | Effet |
| --- | --- |
| `?demo` | charge directement les données de démonstration |
| `?data=<url>` | ouvre une carte partagée (JSON) |
| `?style=<url>` | autre fond de carte MapLibre (style JSON), à la place d'OpenFreeMap |

## Limites

- Les **secteurs** sont une approximation honnête, pas une position : ils disent
  « quelque part dans ce code postal ».
- Les contours des départements ne couvrent que la métropole : à l'échelle de la France,
  les départements d'outre-mer ne sont pas teintés (ils figurent dans le classement,
  et sur la carte dès le niveau intercommunalité).
- L'index et les contours sont une photo du Code officiel géographique : une commune
  nouvelle créée depuis n'y est pas tant qu'on n'a pas relancé
  `node outils/donnees-geo.mjs` (une fois par an suffit).
- Une ville mal écrite **sans** code postal n'est pas devinée : elle reste dans la
  liste des non localisés plutôt que d'atterrir au mauvais endroit.
- Les adresses à l'étranger ne sont pas placées (l'index ne couvre que la France,
  outre-mer compris). Une colonne « Pays » est utilisée si elle existe.
- La carte teinte la commune, jamais l'adresse.
- Il faut une connexion pour le fond de carte.

## Ligne de commande : directement depuis l'API HelloAsso

[`cli/helloasso_carte.py`](cli/helloasso_carte.py) (Python 3 standard, sans
dépendance) lit les commandes d'un formulaire par l'API HelloAsso et écrit le même
JSON agrégé (même format, mêmes règles de secteur et d'intercommunalité), que la page
sait ouvrir. Pratique pour mettre à jour une carte chaque semaine sans repasser par
l'export. Un test commun (`test/parite.json`) vérifie que la page et le script écrivent
exactement le même JSON pour la même entrée.

Crée un client API dans l'espace d'administration HelloAsso de l'association
(rubrique consacrée à l'API), puis :

```sh
export HELLOASSO_CLIENT_ID=…        # jamais dans un fichier du dépôt
export HELLOASSO_CLIENT_SECRET=…
export HELLOASSO_ORG=slug-de-l-association

python3 cli/helloasso_carte.py --liste                       # formulaires d'événement
python3 cli/helloasso_carte.py --formulaire mon-evenement-2027 \
  --lieu "Champ de Mars, Valence" --sortie carte.json
```

Options : `--type Membership` pour une campagne d'adhésion, `--titre`, `--lieu`
(adresse à chercher ou `lng,lat`), `--garder-attente`. Les lignes non localisées
sont affichées dans le terminal, jamais écrites dans le JSON. Si aucun participant
n'a de code postal, de ville ni d'adresse (même chez le payeur), le script le dit et
n'écrit pas de carte vide.

Pièges de l'API rencontrés en vrai, et gérés par le script :

- `/v5/organizations/{org}/forms/{type}/{slug}/participants` répond **403** avec une
  clé d'association : il faut lire `/orders?withDetails=true` et parcourir les pages
  avec `continuationToken`.
- Cloudflare, devant l'API, refuse l'agent par défaut `Python-urllib` : le script
  envoie un `User-Agent` explicite.
- La liste des formulaires se demande avec `/organizations/{org}/forms?formTypes=Event`
  (`/forms/Event` répond 405).
- Les articles « liste d'attente » sont des inscriptions comme les autres : on les
  repère par « attente » dans le nom du tarif.

## Développer

```sh
python3 -m http.server 8000      # puis http://localhost:8000
node --test                       # logique de lecture et de résolution (Node 18+)
python3 -m unittest discover -s cli
node outils/donnees-geo.mjs       # régénère data/communes.json et data/contours/ (une fois par an)
```

Aucune étape de construction. La page marche aussi ouverte comme fichier local
(double-clic sur `index.html`), à deux détails près : le bouton de démonstration a
besoin d'un serveur, et la police est remplacée par celle du système.

| Fichier | Rôle |
| --- | --- |
| `index.html`, `style.css` | la page |
| `js/resolve.js` | lecture des fichiers, colonnes, résolution des communes, agrégats, classes de couleur, position des chiffres (sans DOM, testé sous Node) |
| `js/app.js` | carte en aplats, chargement des contours, panneau, exports |
| `data/departements.js` | contours simplifiés des départements (voir Crédits) |
| `data/communes.json` | index des communes : code INSEE, nom, codes postaux, centre, population, intercommunalité |
| `data/contours/communes/`, `data/contours/epci/` | contours des communes et des intercommunalités, un fichier TopoJSON par département |
| `outils/donnees-geo.mjs` | prépare l'index et les contours (API Géo, Etalab, [mapshaper](https://github.com/mbloch/mapshaper)) |
| `cli/helloasso_carte.py` | la même résolution en Python, branchée sur l'API HelloAsso |
| `demo/participants-demo.csv` | données inventées au format d'un export HelloAsso |
| `test/`, `cli/test_*.py` | tests ; `test/parite.json` est partagé par les deux |
| `fonts/`, `vendor/` | police Archivo, SheetJS et topojson-client, servis avec la page |

## Crédits

- Fond de carte : [OpenFreeMap](https://openfreemap.org/), © [OpenMapTiles](https://openmaptiles.org/), données © [contributeurs OpenStreetMap](https://www.openstreetmap.org/copyright).
- Index des communes et des intercommunalités : [API Géo](https://geo.api.gouv.fr/) (DINUM), sous Licence Ouverte. Recherche d'adresse : Géoplateforme (IGN).
- Contours des communes et des intercommunalités : [IGN Admin Express](https://geoservices.ign.fr/adminexpress) dans la version simplifiée à 100 m d'[Etalab](https://etalab-datasets.geo.data.gouv.fr/contours-administratifs/) (édition 2026), sous [Licence Ouverte](https://www.etalab.gouv.fr/licence-ouverte-open-licence/) ; une intercommunalité est la fusion de ses communes.
- Contours des départements : [IGN Admin Express COG](https://geoservices.ign.fr/adminexpress) (édition 2018), sous [Licence Ouverte](https://www.etalab.gouv.fr/licence-ouverte-open-licence/), dans la version simplifiée de [france-geojson](https://github.com/gregoiredavid/france-geojson) (Grégoire David) ; coordonnées arrondies à 3 décimales pour ce dépôt.
- [MapLibre GL JS](https://maplibre.org/) (BSD-3), [SheetJS](https://sheetjs.com/) Community Edition (Apache 2.0, voir `vendor/`), [topojson-client](https://github.com/topojson/topojson-client) (ISC, voir `vendor/`), police [Archivo](https://github.com/Omnibus-Type/Archivo) (SIL OFL, voir `fonts/OFL.txt`).

## Licence

[MIT](LICENSE). HelloAsso est une marque de HelloAsso ; ce projet n'est ni produit
ni approuvé par HelloAsso.

---

### In English

**HelloAsso participants map.** Drop the participant export (`.xlsx` or `.csv`) of a
[HelloAsso](https://www.helloasso.com/) event and see where your participants come
from: a shaded map, key figures, rankings, distances to the venue, PNG and
aggregated JSON export. Unofficial and not affiliated with
HelloAsso. The map only shows shaded areas, never points: departments, then
intercommunal bodies (EPCI), then communes as you zoom in, with 5 rounded classes
computed on the level shown. The file never leaves the browser, and neither do
postcodes or town names: the commune index and the outlines (one file per
department) are served with the page; the French government's Geo API is only a
fallback. The map shows up in under a second.
Shared postcodes are resolved from the written town name, or counted as a hatched
"sector" (attributed to the EPCI with the most inhabitants among its communes);
waiting-list rows are excluded. A dependency-free Python CLI builds the same JSON
from the HelloAsso API. Outlines: IGN Admin Express via Etalab (Licence Ouverte).
MIT licensed.
