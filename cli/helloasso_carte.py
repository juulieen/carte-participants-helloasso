#!/usr/bin/env python3
"""Carte des participants à partir de l'API HelloAsso.

Lit les commandes d'un formulaire HelloAsso (un événement, par défaut) et écrit
le JSON agrégé que la page sait recharger : des communes et leurs effectifs,
aucune donnée personnelle. Python standard, sans dépendance.

Identifiants (dans l'environnement, jamais dans un fichier du dépôt) :

    export HELLOASSO_CLIENT_ID=…
    export HELLOASSO_CLIENT_SECRET=…
    export HELLOASSO_ORG=slug-de-l-association

Exemples :

    python3 cli/helloasso_carte.py --liste
    python3 cli/helloasso_carte.py --formulaire mon-evenement-2027 --lieu "Champ de Mars, Valence"

La résolution des communes est la même que celle de la page (js/resolve.js) :
un code postal partagé est départagé par le nom de commune écrit ; sinon le
participant compte dans un « secteur » qui garde les codes INSEE de ses communes
et compte pour l'intercommunalité (EPCI) qui réunit le plus d'habitants de ces
communes. Une commune sans code postal n'est retenue que si son nom est exact.
Pour la même entrée, le JSON écrit est le même que celui de la page
(test commun : test/parite.json).
"""

import argparse
import json
import math
import os
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import date

HELLOASSO_API = "https://api.helloasso.com"
GEO_API = "https://geo.api.gouv.fr"
GEOCODER = "https://data.geopf.fr/geocodage"
# L'EPCI (intercommunalité) sert à la vue « par intercommunalité » de la page.
FIELDS = "nom,code,centre,codeDepartement,population,codeEpci,epci"
FORMAT = "carte-participants-helloasso"
VERSION = 2
# Cloudflare, devant l'API HelloAsso, refuse l'agent par défaut de urllib (« Python-urllib »).
USER_AGENT = "carte-participants-helloasso/1.0 (+https://github.com/juulieen/carte-participants-helloasso)"

# ------------------------------------------------------------------ texte


def norm(text):
    """Minuscules sans accents ni ponctuation : « St-Benoît » → « saint benoit »."""
    text = str(text or "").lower().replace("œ", "oe").replace("æ", "ae")
    text = unicodedata.normalize("NFD", text)
    text = "".join(c for c in text if unicodedata.category(c) != "Mn")
    text = re.sub(r"[^a-z0-9]+", " ", text)
    text = re.sub(r"\bst\b", "saint", text)
    text = re.sub(r"\bste\b", "sainte", text)
    return text.strip()


def levenshtein(a, b):
    if a == b:
        return 0
    if not a or not b:
        return len(a or b)
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


# --------------------------------------------------------------- champs

PAYER = re.compile(r"\b(payeur|acheteur|payer|buyer|facturation|souscripteur)\b")
OTHER_PLACE = re.compile(
    r"\b(naissance|club|association|urgence|prevenir|mail|email|courriel|electronique|employeur|entreprise|societe|ecole|etablissement|travail|structure)\b"
)


def _score(key, h):
    if key == "cp":
        if h in ("cp", "code postal", "codepostal"):
            return 3
        if re.search(r"\b(code postal|codepostal|zip|zipcode|postcode|postal code)\b", h):
            return 2
        return 1 if re.search(r"\b(cp|postal)\b", h) else 0
    if key == "ville":
        if re.fullmatch(r"ville|commune|localite|city|town", h):
            return 3
        if re.match(r"(ville|commune|localite|city)\b", h):
            return 2
        return 1 if re.search(r"\b(ville|commune|localite|city)\b", h) else 0
    if key == "adresse":
        if re.fullmatch(r"adresse|address|adresse postale", h):
            return 3
        if re.match(r"(adresse|address)\b", h):
            return 2
        return 1 if re.search(r"\b(adresse|address|domicile)\b", h) else 0
    if key == "pays":
        if re.fullmatch(r"pays|country", h):
            return 3
        return 1 if re.search(r"\b(pays|country)\b", h) else 0
    return 0


def pick_fields(names):
    """Nom du champ personnalisé le plus probable pour chaque rôle (code postal, ville, adresse, pays)."""
    best, score = {}, {}
    for name in names:
        h = norm(name)
        if not h or OTHER_PLACE.search(h) or PAYER.search(h):
            continue
        for key in ("cp", "ville", "adresse", "pays"):
            s = _score(key, h)
            if s > score.get(key, 0):
                score[key], best[key] = s, name
    return best


# ----------------------------------------------------------------- lieux

CP_RE = re.compile(r"\b(\d{2}) ?(\d{3})\b")
CP4_RE = re.compile(r"^\s*(\d{4})\b")
STREET_RE = re.compile(
    r"\d|\b(rue|chemin|impasse|avenue|av|route|rte|boulevard|bd|place|allee|lotissement|residence|lieu dit|lieudit|hameau|quartier|bat|batiment|appartement|apt|bp|cedex)\b"
)
FRANCE = re.compile(r"^(france|fr|fra|france metropolitaine|guadeloupe|martinique|guyane|guyane francaise|la reunion|reunion|mayotte)$")


def last_cp(text):
    found = CP_RE.findall(text or "")
    return "".join(found[-1]) if found else ""


def clean_city(text):
    t = CP_RE.sub(" ", str(text or ""))
    t = re.sub(r"\b\d{4}\b", " ", t)
    t = re.sub(r"\(\s*\d{1,3}\s*\)", " ", t)
    t = re.sub(r"\bcedex\b(\s*\d+)?", " ", t, flags=re.I)
    t = re.sub(r"[()]", " ", t)
    t = re.sub(r"\s+", " ", t)
    return re.sub(r"^[\s,;\-/]+|[\s,;\-/]+$", "", t)


def read_place(cp_field="", ville_field="", address="", country=""):
    cp_field, ville_field, address = (cp_field or "").strip(), (ville_field or "").strip(), (address or "").strip()
    cp = last_cp(cp_field) or last_cp(ville_field) or last_cp(address)
    padded = ""
    if not cp:
        m = CP4_RE.match(cp_field)  # Excel supprime le zéro initial : 07500 devient 7500.
        if m:
            padded = "0" + m.group(1)
    return {
        "cp": cp, "cpPadded": padded, "city": clean_city(f"{ville_field} {cp_field}"),
        "address": address, "country": (country or "").strip(),
    }


def is_empty(p):
    return not (p["cp"] or p["cpPadded"] or p["city"] or p["address"])


def make_reg(place, *, waiting=False, cancelled=False, via_payer=False):
    country = norm(place["country"])
    return {
        "cp": place["cp"], "cpPadded": place["cpPadded"], "city": place["city"], "address": place["address"],
        "foreign": bool(country) and not FRANCE.match(country),
        "waiting": waiting, "cancelled": cancelled, "viaPayer": via_payer,
    }


# --------------------------------------------------------------- communes


def to_commune(c):
    centre = (c or {}).get("centre") or {}
    if not centre.get("coordinates"):
        return None
    epci = c.get("epci") or {}
    return {"id": c["code"], "nom": c["nom"], "dept": c.get("codeDepartement") or "", "population": c.get("population") or 0,
            "epci": c.get("codeEpci") or epci.get("code") or "", "epciNom": epci.get("nom") or "",
            "lng": centre["coordinates"][0], "lat": centre["coordinates"][1]}


def top_key(totals):
    """Clé du plus gros total ; à égalité, la plus petite clé (comme topKey() de resolve.js)."""
    return min(totals, key=lambda k: (-totals[k], k)) if totals else ""


def round4(x):
    """Arrondi au 1/10 000 comme Math.round de JavaScript (demi vers le haut), pour des JSON identiques."""
    return math.floor(x * 1e4 + 0.5) / 1e4


def exact_homonyms(data, name):
    n = norm(name)
    return [c for c in (to_commune(x) for x in data or []) if c and norm(c["nom"]) == n]


def mentions(text, nom):
    return f" {norm(nom)} " in f" {norm(text)} "


def pick_by_text(cands, reg):
    """Commune la plus probable parmi celles d'un code postal, d'après le texte écrit."""
    in_city = [c for c in cands if reg["city"] and mentions(reg["city"], c["nom"])]
    if in_city:
        return max(in_city, key=lambda c: len(c["nom"])), "cp-ville"
    typed = norm(reg["city"])
    if len(typed) >= 4 and typed not in ("saint", "sainte", "le", "la", "les"):
        starts = [c for c in cands if norm(c["nom"]).startswith(typed + " ")]
        if len(starts) == 1:
            return starts[0], "cp-ville"
    addr = f" {norm(reg['address'])} "
    best, best_pos = None, -1
    for c in cands:
        pos = addr.rfind(f" {norm(c['nom'])} ")
        if pos < 0:
            continue
        if pos > best_pos or (pos == best_pos and len(c["nom"]) > len(best["nom"])):
            best, best_pos = c, pos
    if best:
        return best, "cp-adresse"
    compact = typed.replace(" ", "")
    if len(compact) >= 4:
        scored = sorted(((levenshtein(compact, norm(c["nom"]).replace(" ", "")), i, c) for i, c in enumerate(cands)), key=lambda x: (x[0], x[1]))
        limit = 2 if len(compact) >= 8 else 1
        if scored and scored[0][0] <= limit and (len(scored) == 1 or scored[1][0] > scored[0][0]):
            return scored[0][2], "cp-approx"
    return None, None


def sector(cp, cands):
    """Code postal partagé, commune non écrite : un secteur au barycentre pondéré par la population.

    Département et intercommunalité : ceux qui réunissent le plus d'habitants des communes du secteur.
    """
    w = lambda c: max(c["population"], 1)  # noqa: E731
    total = sum(w(c) for c in cands)
    depts, epcis, epci_names = {}, {}, {}
    for c in cands:
        depts[c["dept"]] = depts.get(c["dept"], 0) + w(c)
        if c.get("epci"):
            epcis[c["epci"]] = epcis.get(c["epci"], 0) + w(c)
            epci_names[c["epci"]] = c.get("epciNom") or ""
    by_pop = sorted(cands, key=lambda c: -c["population"])
    epci = top_key(epcis)
    return {
        "id": f"cp:{cp}", "nom": f"Secteur {cp}", "dept": top_key(depts), "population": total,
        "communes": [c["nom"] for c in by_pop], "codes": [c["id"] for c in by_pop],
        "epci": epci, "epciNom": epci_names.get(epci, ""),
        "lng": sum(c["lng"] * w(c) for c in cands) / total,
        "lat": sum(c["lat"] * w(c) for c in cands) / total,
    }


def name_query(reg):
    n = norm(clean_city(reg["city"]))
    return "" if len(n) < 2 or STREET_RE.search(n) else n


def locate(reg, geo, prefer_dept="", names=True):
    """Commune d'une inscription : {'status': 'found'|'need'|'unresolved', …}, comme locate() de resolve.js."""
    if reg["foreign"]:
        return {"status": "unresolved", "reason": "etranger"}
    network_error = False
    if reg["cp"]:
        cands = geo.postcode(reg["cp"])
        if cands is None:
            network_error = True
        elif len(cands) == 1:
            return {"status": "found", "place": cands[0], "how": "cp"}
        elif cands:
            place, how = pick_by_text(cands, reg)
            if place:
                return {"status": "found", "place": place, "how": how}
            return {"status": "found", "place": sector(reg["cp"], cands), "how": "secteur"}
    elif reg["cpPadded"]:
        # Code à 4 chiffres : complété seulement si la ville écrite le confirme
        # (sinon « 1000 Bruxelles » deviendrait Bourg-en-Bresse, 01000).
        cands = geo.postcode(reg["cpPadded"])
        if cands:
            place, _ = pick_by_text(cands, reg)
            if place:
                return {"status": "found", "place": place, "how": "cp-complete"}
    q = name_query(reg)
    if not q:
        if network_error:
            return {"status": "unresolved", "reason": "reseau"}
        if reg["cp"]:
            return {"status": "unresolved", "reason": "cp-inconnu"}
        return {"status": "unresolved", "reason": "illisible" if (reg["city"] or reg["address"] or reg["cpPadded"]) else "vide"}
    if not names:
        return {"status": "need", "kind": "name", "key": q}
    homs = geo.name(q)
    if homs is None:
        return {"status": "unresolved", "reason": "reseau"}
    if not homs:
        return {"status": "unresolved", "reason": "reseau" if network_error else "nom-inconnu"}
    # Homonymes : le département principal de l'événement d'abord, puis la plus peuplée.
    best = sorted(homs, key=lambda c: (c["dept"] != prefer_dept, -c["population"]))[0]
    return {"status": "found", "place": best, "how": "nom"}


def dominant_dept(results):
    counts = Counter(r["place"]["dept"] for r in results if r["status"] == "found" and r["how"] != "nom" and r["place"]["dept"])
    return top_key(counts)


def resolve_all(regs, geo, workers=6):
    """Codes postaux d'abord (en parallèle), puis les noms seuls avec le département principal en tête."""
    keys = sorted({r["cp"] or r["cpPadded"] for r in regs if r["cp"] or r["cpPadded"]})
    with ThreadPoolExecutor(max_workers=workers) as pool:
        list(pool.map(geo.postcode, keys))
    first = [locate(r, geo, names=False) for r in regs]
    prefer = dominant_dept(first)
    return [locate(r, geo, prefer) for r in regs], prefer


def aggregate(regs, results, exclude_waiting=True, exclude_cancelled=True):
    excluded = {"attente": 0, "annule": 0}
    by_id, unresolved = {}, Counter()
    participants = located = via_payer = 0
    for reg, r in zip(regs, results):
        if reg["waiting"] and exclude_waiting:
            excluded["attente"] += 1
            continue
        if reg["cancelled"] and exclude_cancelled:
            excluded["annule"] += 1
            continue
        participants += 1
        if r["status"] != "found":
            cp = reg["cp"] or reg["cpPadded"][1:]
            unresolved[(" ".join(x for x in (cp, reg["city"]) if x) or "Aucun lieu", r.get("reason", ""))] += 1
            continue
        located += 1
        via_payer += reg["viaPayer"]
        p = r["place"]
        c = by_id.setdefault(p["id"], place_entry(p))
        c["count"] += 1
    communes = sorted(by_id.values(), key=lambda c: (-c["count"], norm(c["nom"]), c["nom"]))
    return {"participants": participants, "located": located, "viaPayer": via_payer, "excluded": excluded,
            "unresolved": unresolved.most_common(), "communes": communes}


def place_entry(p):
    """Commune ou secteur de la carte : `insee` est le code de la commune, ou la liste des codes du secteur."""
    e = {"id": p["id"], "nom": p["nom"], "dept": p.get("dept") or "",
         "insee": list(p["codes"]) if "codes" in p else p["id"],
         "epci": p.get("epci") or "", "epciNom": p.get("epciNom") or "",
         "lng": round4(p["lng"]), "lat": round4(p["lat"]), "count": 0}
    if "communes" in p:
        e["communes"] = list(p["communes"])
    return e


def epcis(communes):
    """Effectifs par intercommunalité ; un secteur compte pour l'EPCI qui réunit le plus d'habitants de ses communes."""
    by_code = {}
    for c in communes:
        if not c.get("epci"):
            continue
        e = by_code.setdefault(c["epci"], {"code": c["epci"], "nom": "", "count": 0})
        if not e["nom"] and c.get("epciNom"):
            e["nom"] = c["epciNom"]
        e["count"] += c["count"]
    return sorted(by_code.values(), key=lambda e: (-e["count"], e["code"]))


def has_any_place(regs):
    return any(r["cp"] or r["cpPadded"] or r["city"] or r["address"] for r in regs)


NO_PLACE = ("Aucun participant n'a de code postal, de ville ni d'adresse (ni dans les champs du formulaire, "
            "ni dans l'adresse du payeur) : impossible de placer qui que ce soit sur une carte. "
            "Ajoute un champ « Code postal » au formulaire HelloAsso pour les prochaines inscriptions.")


def to_share(summary, title="", venue=None, dept_names=None, generated_at=None):
    depts = Counter()
    for c in summary["communes"]:
        depts[c["dept"]] += c["count"]
    return {
        "format": FORMAT,
        "version": VERSION,
        "title": title,
        "generatedAt": generated_at or date.today().isoformat(),
        "venue": {"name": venue.get("name", ""), "lng": round4(venue["lng"]), "lat": round4(venue["lat"])} if venue else None,
        "totals": {
            "participants": summary["participants"], "located": summary["located"],
            "unresolved": summary["participants"] - summary["located"], "excluded": dict(summary["excluded"]),
        },
        "communes": [{k: c[k] for k in ("id", "nom", "dept", "insee", "epci", "lng", "lat", "count", "communes") if k in c}
                     for c in summary["communes"]],
        "departements": [{"code": k, "nom": (dept_names or {}).get(k, ""), "count": v}
                         for k, v in sorted(depts.items(), key=lambda kv: (-kv[1], kv[0]))],
        "epcis": epcis(summary["communes"]),
    }


# ------------------------------------------------------------------- réseau


def http_json(url, *, data=None, headers=None, tries=4, fatal=True):
    last = None
    for attempt in range(tries):
        req = urllib.request.Request(url, data=data, headers={"User-Agent": USER_AGENT, "Accept": "application/json", **(headers or {})})
        try:
            with urllib.request.urlopen(req, timeout=30) as res:
                return json.load(res)
        except urllib.error.HTTPError as err:
            if err.code < 500 and err.code != 429:
                if not fatal:
                    raise
                hint = ""
                if err.code == 403 and "/participants" in url:
                    hint = " (avec une clé d'association, passer par /orders?withDetails=true)"
                elif err.code == 403:
                    hint = " (la clé API a-t-elle accès à cette association ?)"
                raise SystemExit(f"{url.split('?')[0]} → {err.code}{hint} {err.read()[:200]!r}")
            last = err
        except (urllib.error.URLError, TimeoutError) as err:
            last = err
        time.sleep(1.5 * (attempt + 1))
    if not fatal:
        raise ConnectionError(str(last))
    raise SystemExit(f"{url.split('?')[0]} injoignable : {last}")


class Geo:
    """Requêtes à l'API Géo, une seule fois par code postal et par nom. None = erreur réseau."""

    def __init__(self):
        self.cp, self.names = {}, {}

    def postcode(self, cp):
        if cp not in self.cp:
            try:
                data = http_json(f"{GEO_API}/communes?codePostal={urllib.parse.quote(cp)}&fields={FIELDS}&format=json", fatal=False)
                self.cp[cp] = [c for c in (to_commune(x) for x in data) if c]
            except (urllib.error.HTTPError, ConnectionError):
                self.cp[cp] = None
        return self.cp[cp]

    def name(self, n):
        if n not in self.names:
            try:
                data = http_json(f"{GEO_API}/communes?nom={urllib.parse.quote(n)}&fields={FIELDS}&boost=population&limit=20&format=json", fatal=False)
                self.names[n] = exact_homonyms(data, n)
            except (urllib.error.HTTPError, ConnectionError):
                self.names[n] = None
        return self.names[n]


def departement_names():
    try:
        return {d["code"]: d["nom"] for d in http_json(f"{GEO_API}/departements?fields=nom,code", fatal=False)}
    except (urllib.error.HTTPError, ConnectionError):
        return {}


# --------------------------------------------------------------- HelloAsso


def helloasso_token():
    missing = [k for k in ("HELLOASSO_CLIENT_ID", "HELLOASSO_CLIENT_SECRET") if not os.environ.get(k)]
    if missing:
        raise SystemExit("variable(s) d'environnement manquante(s) : " + ", ".join(missing))
    form = {"grant_type": "client_credentials", "client_id": os.environ["HELLOASSO_CLIENT_ID"], "client_secret": os.environ["HELLOASSO_CLIENT_SECRET"]}
    body = http_json(f"{HELLOASSO_API}/oauth2/token", data=urllib.parse.urlencode(form).encode(),
                     headers={"Content-Type": "application/x-www-form-urlencoded"})
    return body["access_token"]


def paginate(token, path, params):
    """Toutes les pages d'une liste HelloAsso (pagination par continuationToken)."""
    params = dict(params, pageSize=100)
    for _ in range(500):
        page = http_json(f"{HELLOASSO_API}{path}?{urllib.parse.urlencode(params)}", headers={"Authorization": f"Bearer {token}"})
        data = page.get("data") or []
        yield from data
        token_next = (page.get("pagination") or {}).get("continuationToken")
        if not data or not token_next:
            return
        params["continuationToken"] = token_next


def list_forms(token, org, form_type):
    # /forms/{type} répond 405 : la liste se demande avec le filtre formTypes.
    return list(paginate(token, f"/v5/organizations/{org}/forms", {"formTypes": form_type}))


def registrations(orders):
    """Une inscription par article Registration/Membership : lieu du participant, à défaut celui du payeur."""
    regs, skipped = [], Counter()
    for order in orders:
        payer = order.get("payer") or {}
        for item in order.get("items") or []:
            if item.get("type") not in ("Registration", "Membership"):
                continue
            state = item.get("state")
            cancelled = state in ("Canceled", "Refunded", "Deleted", "Contested")
            if not cancelled and state not in ("Processed", "Registered"):
                skipped[state or "?"] += 1  # paiement en attente, état inconnu
                continue
            answers = {f.get("name") or "": str(f.get("answer") or "") for f in item.get("customFields") or []}
            pick = pick_fields(answers)
            get = lambda k: answers.get(pick[k], "") if k in pick else ""  # noqa: E731
            cp_field = get("cp")
            ville = get("ville") if pick.get("ville") != pick.get("cp") else ""
            adresse = get("adresse") if pick.get("adresse") not in (pick.get("cp"), pick.get("ville")) else ""
            place = read_place(cp_field, ville, adresse, get("pays"))
            via_payer = False
            if is_empty(place):
                alt = read_place(payer.get("zipCode") or "", payer.get("city") or "", payer.get("address") or "", payer.get("country") or "")
                if not is_empty(alt):
                    place, via_payer = alt, True
            waiting = bool(re.search(r"\battente\b", norm(item.get("name"))))
            regs.append(make_reg(place, waiting=waiting, cancelled=cancelled, via_payer=via_payer))
    return regs, skipped


def venue_from(text):
    if not text:
        return None
    m = re.fullmatch(r"\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*(?:,\s*(.+))?", text)
    if m:
        return {"lng": float(m.group(1)), "lat": float(m.group(2)), "name": (m.group(3) or "").strip()}
    data = http_json(f"{GEOCODER}/search?q={urllib.parse.quote(text)}&limit=1")
    feats = data.get("features") or []
    if not feats:
        raise SystemExit(f"lieu introuvable : {text}")
    lng, lat = feats[0]["geometry"]["coordinates"]
    return {"lng": lng, "lat": lat, "name": feats[0]["properties"].get("label") or text}


# ------------------------------------------------------------------- main


def main(argv=None):
    ap = argparse.ArgumentParser(description="Carte des participants d'un formulaire HelloAsso (JSON agrégé, sans donnée personnelle).")
    ap.add_argument("--org", default=os.environ.get("HELLOASSO_ORG"), help="slug de l'association (sinon HELLOASSO_ORG)")
    ap.add_argument("--type", default="Event", help="type de formulaire : Event (défaut), Membership…")
    ap.add_argument("--liste", action="store_true", help="lister les formulaires de ce type, puis quitter")
    ap.add_argument("--formulaire", help="slug du formulaire (dernière partie de son adresse HelloAsso)")
    ap.add_argument("--titre", default="", help="titre de la carte (par défaut : celui du formulaire)")
    ap.add_argument("--lieu", help="lieu de l'événement : « lng,lat[,nom] » ou une adresse à chercher")
    ap.add_argument("--garder-attente", action="store_true", help="compter aussi la liste d'attente")
    ap.add_argument("--sortie", "-o", help="fichier JSON à écrire (par défaut : carte-<formulaire>.json)")
    args = ap.parse_args(argv)
    if not args.org:
        ap.error("préciser --org ou la variable HELLOASSO_ORG")

    token = helloasso_token()
    if args.liste or not args.formulaire:
        forms = list_forms(token, args.org, args.type)
        if not forms:
            print(f"Aucun formulaire de type {args.type} pour {args.org}.", file=sys.stderr)
        for f in forms:
            start = (f.get("startDate") or "")[:10]
            print(f"{f.get('formSlug')}\t{start}\t{f.get('title') or ''}")
        if not args.formulaire:
            if not args.liste:
                print("\nPréciser --formulaire <slug> pour construire la carte.", file=sys.stderr)
            return

    path = f"/v5/organizations/{args.org}/forms/{args.type}/{args.formulaire}/orders"
    orders = list(paginate(token, path, {"withDetails": "true"}))
    regs, skipped = registrations(orders)
    if not regs:
        raise SystemExit("Aucune inscription trouvée dans ce formulaire.")
    if not has_any_place(regs):
        raise SystemExit(NO_PLACE)
    title = args.titre
    if not title:
        try:
            form = http_json(f"{HELLOASSO_API}/v5/organizations/{args.org}/forms/{args.type}/{args.formulaire}/public",
                             headers={"Authorization": f"Bearer {token}"}, fatal=False)
            title = form.get("title") or ""
        except (urllib.error.HTTPError, ConnectionError):
            title = ""

    geo = Geo()
    results, _ = resolve_all(regs, geo)
    summary = aggregate(regs, results, exclude_waiting=not args.garder_attente)
    share = to_share(summary, title=title, venue=venue_from(args.lieu), dept_names=departement_names())
    out = args.sortie or f"carte-{args.formulaire}.json"
    with open(out, "w", encoding="utf-8") as fh:
        json.dump(share, fh, ensure_ascii=False, indent=1)
        fh.write("\n")

    s = summary
    sectors = sum(c["count"] for c in s["communes"] if "communes" in c)
    print(f"{s['participants']} participants, {s['located']} localisés, {len(s['communes'])} communes ou secteurs, "
          f"{len(share['epcis'])} intercommunalités, {len(share['departements'])} départements ; "
          f"{sectors} comptés au code postal seulement.", file=sys.stderr)
    if s["excluded"]["attente"] or s["excluded"]["annule"]:
        print(f"Exclus : {s['excluded']['attente']} en liste d'attente, {s['excluded']['annule']} annulés ou remboursés.", file=sys.stderr)
    if skipped:
        print("Ignorés (paiement non abouti) : " + ", ".join(f"{n} {k}" for k, n in skipped.items()), file=sys.stderr)
    if s["unresolved"]:
        print("Non localisés (affichés ici seulement, absents du JSON) :", file=sys.stderr)
        for (label, reason), n in s["unresolved"][:25]:
            print(f"  {label}  ×{n}  ({reason})", file=sys.stderr)
    print(f"→ {out}", file=sys.stderr)


if __name__ == "__main__":
    main()
