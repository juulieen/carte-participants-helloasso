"""Tests de la CLI (même logique que js/resolve.js) : python3 -m unittest discover -s cli"""
import json
import os
import unittest

import helloasso_carte as H

AGGLO = ("200000001", "Agglomération exemple")
COLLINES = ("200000002", "Communauté de communes des Collines (exemple)")


def com(nom, code, dept, pop, lng, lat, epci=None):
    c = {"nom": nom, "code": code, "codeDepartement": dept, "population": pop, "centre": {"type": "Point", "coordinates": [lng, lat]}}
    if epci:
        c["codeEpci"], c["epci"] = epci[0], {"code": epci[0], "nom": epci[1]}
    return c


POSTCODES = {
    "26000": [com("Valence", "26362", "26", 64000, 4.91, 44.92, AGGLO)],
    "26120": [com("Chabeuil", "26064", "26", 6833, 5.02, 44.90, AGGLO), com("Montélier", "26197", "26", 4323, 5.03, 44.93, AGGLO),
              com("Malissard", "26170", "26", 3294, 4.95, 44.90, AGGLO), com("Montmeyran", "26206", "26", 2960, 4.97, 44.83, COLLINES),
              com("Upie", "26359", "26", 1556, 4.98, 44.80, COLLINES)],
    "86000": [com("Poitiers", "86194", "86", 89000, 0.36, 46.58)],
    "07300": [com("Tournon-sur-Rhône", "07324", "07", 10500, 4.83, 45.07), com("Mauves", "07152", "07", 1200, 4.83, 45.04)],
    "07500": [com("Guilherand-Granges", "07102", "07", 11000, 4.87, 44.93)],
    "01000": [com("Bourg-en-Bresse", "01053", "01", 41000, 5.24, 46.20), com("Saint-Denis-lès-Bourg", "01344", "01", 5800, 5.19, 46.20)],
}
NAMES = {
    "poitiers": [com("Poitiers", "86194", "86", 89000, 0.36, 46.58)],
    "saint vallier": [com("Saint-Vallier", "71475", "71", 8800, 4.37, 46.64), com("Saint-Vallier", "26333", "26", 4000, 4.82, 45.18)],
    "bellevue": [com("Saint-Geniès-Bellevue", "31484", "31", 2495, 1.48, 43.68)],
}


class FakeGeo:
    def __init__(self):
        self.calls = []

    def postcode(self, cp):
        self.calls.append(cp)
        return [H.to_commune(c) for c in POSTCODES.get(cp, [])]

    def name(self, n):
        self.calls.append(n)
        return H.exact_homonyms(NAMES.get(n, []), n)


def reg(**kw):
    place = H.read_place(kw.pop("cp", ""), kw.pop("ville", ""), kw.pop("adresse", ""), kw.pop("pays", ""))
    return H.make_reg(place, **kw)


class Resolution(unittest.TestCase):
    def test_norm(self):
        self.assertEqual(H.norm("St-Benoît"), "saint benoit")
        self.assertEqual(H.norm("Vœuil-et-Giget"), "voeuil et giget")

    def test_read_place(self):
        self.assertEqual(H.read_place("26800 (Étoile sur Rhône)")["city"], "Étoile sur Rhône")
        self.assertEqual(H.read_place("26 000", "Valence")["cp"], "26000")
        self.assertEqual(H.read_place("7500", "Guilherand-Granges")["cpPadded"], "07500")
        self.assertEqual(H.read_place("1204", "Genève")["city"], "Genève")

    def test_pick_fields(self):
        names = ["Date de naissance", "Adresse mail", "Ville de naissance", "Adresse", "Code postal", "Club/association", "Ville"]
        self.assertEqual(H.pick_fields(names), {"adresse": "Adresse", "cp": "Code postal", "ville": "Ville"})

    def test_locate(self):
        geo = FakeGeo()
        self.assertEqual(H.locate(reg(cp="26000"), geo)["place"]["nom"], "Valence")
        self.assertEqual(H.locate(reg(cp="26120", ville="Montelier"), geo)["place"]["nom"], "Montélier")
        self.assertEqual(H.locate(reg(cp="26120", ville="Malisard"), geo)["how"], "cp-approx")
        self.assertEqual(H.locate(reg(cp="07300", ville="Tournon"), geo)["place"]["nom"], "Tournon-sur-Rhône")
        self.assertEqual(H.locate(reg(cp="26120", adresse="4 chemin des Vignes 26120 Upie"), geo)["place"]["nom"], "Upie")
        sect = H.locate(reg(cp="26120"), geo)["place"]
        self.assertEqual((sect["id"], sect["nom"]), ("cp:26120", "Secteur 26120"))
        self.assertEqual(sect["communes"][0], "Chabeuil")
        self.assertEqual(sect["codes"], ["26064", "26197", "26170", "26206", "26359"])
        self.assertEqual((sect["epci"], sect["epciNom"]), AGGLO)
        self.assertEqual(H.locate(reg(cp="7500", ville="Guilherand-Granges"), geo)["how"], "cp-complete")
        self.assertEqual(H.locate(reg(cp="1000", ville="Bruxelles"), geo)["status"], "unresolved")
        self.assertEqual(H.locate(reg(ville="Bellevue"), geo)["reason"], "nom-inconnu")
        self.assertEqual(H.locate(reg(ville="St Vallier"), geo)["place"]["dept"], "71")
        self.assertEqual(H.locate(reg(ville="St Vallier"), geo, "26")["place"]["dept"], "26")
        self.assertEqual(H.locate(reg(cp="26000", pays="Suisse"), geo)["reason"], "etranger")

    def test_sector_epci_most_inhabitants(self):
        x, y = ("200000010", "EPCI X"), ("200000020", "EPCI Y")
        cands = [H.to_commune(c) for c in (com("Grande", "99001", "26", 6000, 5.0, 45.0, x), com("Moyenne", "99002", "26", 4000, 5.1, 45.0, y),
                                           com("Petite", "99003", "07", 3500, 5.2, 45.0, y))]
        s = H.sector("99999", cands)
        self.assertEqual((s["epci"], s["epciNom"], s["dept"]), ("200000020", "EPCI Y", "26"))
        tie = H.sector("99998", [H.to_commune(c) for c in (com("A", "99004", "26", 100, 5, 45, y), com("B", "99005", "26", 100, 5, 45, x))])
        self.assertEqual(tie["epci"], "200000010")
        self.assertEqual(H.sector("99997", [H.to_commune(com("Île", "99006", "85", 10, -2, 46))])["epci"], "")

    def test_resolve_all_prefers_main_department(self):
        geo = FakeGeo()
        regs = [reg(cp="26000"), reg(cp="26120", ville="Chabeuil"), reg(ville="Saint-Vallier")]
        results, prefer = H.resolve_all(regs, geo, workers=1)
        self.assertEqual(prefer, "26")
        self.assertEqual(results[2]["place"]["dept"], "26")


class HelloAssoOrders(unittest.TestCase):
    ORDERS = [
        {"payer": {"zipCode": "26120", "city": "Chabeuil"}, "items": [
            {"type": "Registration", "state": "Processed", "name": "Course 10 km",
             "customFields": [{"name": "Code postal", "answer": "26000"}, {"name": "Ville", "answer": "Valence"},
                              {"name": "Adresse mail", "answer": "x@example.org"}]},
            {"type": "Registration", "state": "Processed", "name": "Course 10 km", "customFields": []},
            {"type": "Donation", "state": "Processed", "name": "Don"},
        ]},
        {"payer": {}, "items": [
            {"type": "Registration", "state": "Registered", "name": "Liste d'attente 21 km", "customFields": [{"name": "Code postal", "answer": "26000"}]},
            {"type": "Registration", "state": "Refunded", "name": "Course 10 km", "customFields": [{"name": "Code postal", "answer": "26000"}]},
            {"type": "Registration", "state": "Waiting", "name": "Course 10 km", "customFields": []},
        ]},
    ]

    def test_registrations_and_share(self):
        regs, skipped = H.registrations(self.ORDERS)
        self.assertEqual(len(regs), 4)
        self.assertEqual(skipped, {"Waiting": 1})
        self.assertTrue(regs[1]["viaPayer"])
        self.assertTrue(regs[2]["waiting"])
        self.assertTrue(regs[3]["cancelled"])
        results, _ = H.resolve_all(regs, FakeGeo(), workers=1)
        summary = H.aggregate(regs, results)
        self.assertEqual(summary["excluded"], {"attente": 1, "annule": 1})
        self.assertEqual([(c["nom"], c["count"]) for c in summary["communes"]], [("Chabeuil", 1), ("Valence", 1)])
        share = H.to_share(summary, title="Démo", dept_names={"26": "Drôme"})
        self.assertEqual(share["format"], "carte-participants-helloasso")
        self.assertEqual(share["version"], 2)
        self.assertEqual(share["departements"], [{"code": "26", "nom": "Drôme", "count": 2}])
        self.assertEqual(share["epcis"], [{"code": AGGLO[0], "nom": AGGLO[1], "count": 2}])
        self.assertEqual(share["communes"][0]["insee"], "26064")
        self.assertNotIn("example.org", json.dumps(share))


def order(fields=None, payer=None):
    """Une commande HelloAsso d'un seul participant, avec ses champs personnalisés."""
    return {"payer": payer or {}, "items": [{"type": "Registration", "state": "Processed", "name": "Course 10 km",
                                             "customFields": [{"name": k, "answer": v} for k, v in (fields or {}).items()]}]}


class Formulaires(unittest.TestCase):
    """Les quatre façons de demander la commune rencontrées dans des formulaires HelloAsso, et aucune."""

    def carte(self, orders):
        regs, _ = H.registrations(orders)
        results, _ = H.resolve_all(regs, FakeGeo(), workers=1)
        return regs, [(c["nom"], c["count"]) for c in H.aggregate(regs, results)["communes"]]

    def test_code_postal_seul(self):
        _, communes = self.carte([order({"Code postal": "26000"}), order({"Code postal": "26 000"}), order({"Code postal": "86000"})])
        self.assertEqual(communes, [("Valence", 2), ("Poitiers", 1)])

    def test_champ_unique_ville_code_postal(self):
        for name in ("Ville/Code postal", "Ville / Code postal", "Code postal et ville", "CP - Ville", "Commune / CP"):
            self.assertEqual(H.pick_fields([name, "Adresse mail"]), {"cp": name, "ville": name}, name)
        regs, communes = self.carte([order({"Ville/Code postal": "86000 Poitiers"}), order({"Ville/Code postal": "Poitiers 86000"}),
                                     order({"Ville/Code postal": "Montélier 26120"}), order({"Ville/Code postal": "26120"})])
        self.assertEqual([(r["cp"], r["city"]) for r in regs], [("86000", "Poitiers"), ("86000", "Poitiers"), ("26120", "Montélier"), ("26120", "")])
        self.assertEqual(communes, [("Poitiers", 2), ("Montélier", 1), ("Secteur 26120", 1)])

    def test_ville_seule(self):
        _, communes = self.carte([order({"Ville": "Poitiers"}), order({"Ville": "St Vallier"}), order({"Ville": "Bellevue"})])
        self.assertEqual(communes, [("Poitiers", 1), ("Saint-Vallier", 1)])

    def test_adresse_du_payeur_seulement(self):
        regs, communes = self.carte([order(payer={"address": "3 rue des Écoles", "zipCode": "26120", "city": "Malissard", "country": "FRA"}),
                                     order(payer={"address": "8 avenue de la Gare 86000 Poitiers"})])
        self.assertTrue(all(r["viaPayer"] for r in regs))
        self.assertEqual(communes, [("Malissard", 1), ("Poitiers", 1)])

    def test_rien_du_tout(self):
        regs, _ = H.registrations([order({"Date de naissance": "01/01/1990", "Adresse mail": "a@example.org"}, payer={"email": "b@example.org"})])
        self.assertFalse(H.has_any_place(regs))
        self.assertIn("Ajoute un champ « Code postal »", H.NO_PLACE)


class Parite(unittest.TestCase):
    """Même entrée que le test JS (test/parite.json) : le JSON écrit doit être identique à celui de la page."""

    def test_meme_json_que_la_page(self):
        with open(os.path.join(os.path.dirname(__file__), "..", "test", "parite.json"), encoding="utf-8") as fh:
            fx = json.load(fh)

        class Geo:
            def postcode(self, cp):
                return [c for c in (H.to_commune(x) for x in fx["postcodes"].get(cp, [])) if c]

            def name(self, n):
                return H.exact_homonyms(fx["names"].get(n, []), n)

        results, _ = H.resolve_all(fx["regs"], Geo(), workers=1)
        meta = fx["meta"]
        share = H.to_share(H.aggregate(fx["regs"], results), title=meta["title"], venue=meta["venue"],
                           dept_names=fx["deptNames"], generated_at=meta["generatedAt"])
        self.assertEqual(share, fx["expected"])


if __name__ == "__main__":
    unittest.main()
