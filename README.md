# Carte des participants HelloAsso

Dépose l'export HelloAsso de ton événement, vois d'où viennent tes participants.

**Démo en ligne : https://juulieen.github.io/carte-participants-helloasso/**
(bouton « Essayer avec des données de démonstration », ou directement [`?demo`](https://juulieen.github.io/carte-participants-helloasso/?demo))

![Carte de démonstration : 180 participants inventés autour de Valence, bulles par commune, liens vers le lieu de l'événement](docs/apercu.png)

> Outil libre et **non officiel**, sans aucun lien avec HelloAsso. Il lit simplement
> le fichier d'export que HelloAsso te donne.

## À quoi ça sert

Pour une association, un club, l'organisation d'une course, d'un festival ou d'un
loto qui vend ses billets ou ses inscriptions sur HelloAsso :

- une **carte** des communes d'où viennent les participants, en bulles proportionnelles
  qui se regroupent quand on dézoome ;
- les **chiffres clés** : participants, communes, départements, part localisée ;
- les **classements** des communes et des départements ;
- si tu places le **lieu de l'événement** : des liens vers lui, la distance du plus
  lointain et la distance médiane ;
- une **image PNG** prête à publier, et une **carte partageable** (JSON) qui ne contient
  que des communes et des effectifs.

C'est une page web statique : pas de serveur, pas de compte, pas d'installation.

## Exporter depuis HelloAsso

1. Dans ton espace HelloAsso, ouvre l'événement (ou la campagne d'adhésion).
2. Va dans l'onglet des participants (ou des adhérents).
3. Clique sur **Exporter**, en Excel (`.xlsx`) ou en CSV.
4. Dépose le fichier tel quel sur la page.

La carte a besoin d'un **code postal** ou d'une **ville** par participant. Les
colonnes sont reconnues automatiquement (champs du participant d'abord, ceux du
payeur à défaut ; séparateur `;` ou `,`, UTF-8 ou fichier réenregistré par Excel).
Si la détection échoue, une fenêtre te demande quelles colonnes utiliser. Si ton
formulaire ne demande ni l'un ni l'autre, ajoute un champ « Code postal » pour
tes prochaines inscriptions.

## Ce qui reste privé, ce qui part

Le fichier est lu **dans ton navigateur** et n'est envoyé nulle part.

| Donnée | Où elle va |
| --- | --- |
| Noms, e-mails, téléphones, adresses, dates de naissance | Nulle part : ils restent dans la page |
| Codes postaux, noms de commune | [API Géo](https://geo.api.gouv.fr/) de l'État, pour trouver les communes |
| Adresse tapée dans « Lieu de l'événement » | [Géoplateforme de l'IGN](https://geoservices.ign.fr/documentation/services/services-geoplateforme/geocodage), seulement si tu utilises la recherche |
| Rien de tes données | Fond de carte [OpenFreeMap](https://openfreemap.org/), bibliothèque [MapLibre](https://maplibre.org/) via jsDelivr |

Les requêtes à l'API Géo ne contiennent qu'un code postal ou un nom de commune,
sans rien qui relie ces valeurs à une personne. La police et la lecture des
fichiers Excel ([SheetJS](https://sheetjs.com/)) sont servies avec la page.

Le JSON exporté ne contient que les communes, leurs coordonnées et leurs effectifs.
Attention tout de même : dans un petit village, « 1 participant » peut suffire à
reconnaître quelqu'un. Garde-le en tête avant de publier.

## Comment les communes sont trouvées

- **Code postal à une seule commune** : c'est elle.
- **Code postal partagé** (26120 couvre Chabeuil, Montélier, Malissard…) : on lit le
  nom de commune écrit dans la ville ou l'adresse, y compris abrégé (« Tournon » pour
  Tournon-sur-Rhône) ou avec une petite faute de frappe, mais seulement parmi les
  communes de ce code postal.
- **Code postal partagé, commune non écrite** : le participant compte dans un
  **« Secteur 26120 »**, placé au barycentre des communes du code postal pondéré par
  leur population, avec la liste de ces communes. Jamais la plus peuplée par défaut.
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
  la page pour retrouver la carte sans le fichier d'origine, ou publie-le quelque part
  (dépôt GitHub, gist…) et partage le lien
  `https://juulieen.github.io/carte-participants-helloasso/?data=<adresse du JSON>`
  (le serveur qui héberge le JSON doit autoriser CORS, ce que fait GitHub).

Autres paramètres d'adresse :

| Paramètre | Effet |
| --- | --- |
| `?demo` | charge directement les données de démonstration |
| `?data=<url>` | ouvre une carte partagée (JSON) |
| `?style=<url>` | autre fond de carte MapLibre (style JSON), à la place d'OpenFreeMap |

## Limites

- Les **secteurs** sont une approximation honnête, pas une position : ils disent
  « quelque part dans ce code postal ».
- Une ville mal écrite **sans** code postal n'est pas devinée : elle reste dans la
  liste des non localisés plutôt que d'atterrir au mauvais endroit.
- Les adresses à l'étranger ne sont pas placées (l'API Géo ne couvre que la France,
  outre-mer compris). Une colonne « Pays » est utilisée si elle existe.
- La carte place la commune, jamais l'adresse.
- Il faut une connexion pour l'API Géo et le fond de carte.

## Ligne de commande : directement depuis l'API HelloAsso

[`cli/helloasso_carte.py`](cli/helloasso_carte.py) (Python 3 standard, sans
dépendance) lit les commandes d'un formulaire par l'API HelloAsso et écrit le même
JSON agrégé, que la page sait ouvrir. Pratique pour mettre à jour une carte chaque
semaine sans repasser par l'export.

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
sont affichées dans le terminal, jamais écrites dans le JSON.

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
```

Aucune étape de construction. La page marche aussi ouverte comme fichier local
(double-clic sur `index.html`), à deux détails près : le bouton de démonstration a
besoin d'un serveur, et la police est remplacée par celle du système.

| Fichier | Rôle |
| --- | --- |
| `index.html`, `style.css` | la page |
| `js/resolve.js` | lecture des fichiers, colonnes, résolution des communes, agrégats (sans DOM, testé sous Node) |
| `js/app.js` | carte, panneau, exports |
| `cli/helloasso_carte.py` | la même résolution en Python, branchée sur l'API HelloAsso |
| `demo/participants-demo.csv` | données inventées au format d'un export HelloAsso |
| `test/`, `cli/test_*.py` | tests |
| `fonts/`, `vendor/` | police Archivo et SheetJS, servis avec la page |

## Crédits

- Fond de carte : [OpenFreeMap](https://openfreemap.org/), © [OpenMapTiles](https://openmaptiles.org/), données © [contributeurs OpenStreetMap](https://www.openstreetmap.org/copyright).
- Communes : [API Géo](https://geo.api.gouv.fr/) (DINUM). Recherche d'adresse : Géoplateforme (IGN).
- [MapLibre GL JS](https://maplibre.org/) (BSD-3), [SheetJS](https://sheetjs.com/) Community Edition (Apache 2.0, voir `vendor/`), police [Archivo](https://github.com/Omnibus-Type/Archivo) (SIL OFL, voir `fonts/OFL.txt`).

## Licence

[MIT](LICENSE). HelloAsso est une marque de HelloAsso ; ce projet n'est ni produit
ni approuvé par HelloAsso.

---

### In English

**HelloAsso participants map.** Drop the participant export (`.xlsx` or `.csv`) of a
[HelloAsso](https://www.helloasso.com/) event and see where your participants come
from: proportional bubbles per French commune, key figures, rankings, distances to
the venue, PNG and aggregated JSON export. Unofficial and not affiliated with
HelloAsso. The file never leaves the browser: only postcodes and commune names are
sent to the French government's Geo API. Shared postcodes are resolved from the
written town name, or counted as a "sector" placed at the population-weighted
centroid; waiting-list rows are excluded. A dependency-free Python CLI builds the
same map from the HelloAsso API. MIT licensed.
