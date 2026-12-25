# Pack d'icônes culinaires CookiGram embarqué

CookiList reste autonome hors ligne. [PDR-0001](../decisions/PDR-0001-shopping-companion-autonome.md) définit la réutilisation asymétrique : CookiGram possède les visuels culinaires, CookiList les visuels propres aux achats et conditionnements. Il n'y a pas de fetch d'icônes vers CookiGram au runtime.

## Provenance du lot

- Source épinglée : [CookiGram `35573b48e14bb79eecb74c3002720a0fcf7107b2`](https://github.com/CookiGram/cookigram/tree/35573b48e14bb79eecb74c3002720a0fcf7107b2/static/icons/ingredients).
- Cinq SVG originaux déjà validés par le Human Owner pour le [lot #523](https://github.com/CookiGram/cookigram/issues/523), [PR #526 fusionnée](https://github.com/CookiGram/cookigram/pull/526), commit `be163fa328b4a1f87b41f46e3dbd508f4f278b41` du 3 octobre 2026. Aucune nouvelle génération, modification ou source tierce.
- Notice MIT du dépôt source [au même SHA](https://github.com/CookiGram/cookigram/blob/35573b48e14bb79eecb74c3002720a0fcf7107b2/LICENSE) conservée intégralement dans [`assets/licenses/CookiGram-MIT.txt`](../assets/licenses/CookiGram-MIT.txt), y compris le copyright tel que fourni. Elle accompagne les assets culinaires réutilisés ; les six conditionnements propres à CookiList ne sont pas copiés depuis upstream.
- Au point de départ de ce lot, `assets/icons/` contient 174 SVG culinaires identiques octet pour octet au pack source + six conditionnements locaux. L'ajout des cinq exacts porte la parité à 179 SVG culinaires + six locaux. Le pack source a pour empreinte de manifeste `d4736cd78e9093dd46a8f6816a42abd24b65e56151fa8395b3de40971e6eab26` (lignes triées par nom, format `sha256` + deux espaces + `filename` + LF ; uniquement les 179 SVG upstream).

| Asset | Blob Git upstream | SHA-256 |
| --- | --- | --- |
| `avocat.svg` | `dcab2c16cbfbb4abcc96f7b1f0e8069b3f255be5` | `a4f33eb7d71c4c9bb94666274cbec3f607d2087285be47c03df64f150c4d7964` |
| `mayonnaise.svg` | `13f66e7654c7ab74b8692fde57a2e34718e0cef3` | `ba8fa9bd0502cdd50891d0b216eda2b6fcfc86121a9e3b9c9b87a44c3fefcd22` |
| `nori.svg` | `a05cb8e0d4ee3aa269ba7d5834fff5ea3bd9ccb3` | `fab23bdcd478f8e82a4bb27b0bed908a488e9738f53deb638293f8e839beb33f` |
| `patate-douce.svg` | `e7be45b372f61d6ad3ad614f1dc62095bdc4227c` | `97e2b350aeccb8153da244274196942facbd9014b7fa5924f9736a863b1ac37c` |
| `pate-a-pizza.svg` | `74ed68f3de66c42cbb32df52439bcb402d48aed4` | `06ea782838afeb0c0eab8a7dc9e334a32cd353ac195227b4f615947c5facc50d` |

## Contrôle de cohérence et hors ligne

Le [snapshot de catalogue](catalog-sync.md) est une sortie CI, **jamais** éditée à la main. Le pack local reste versionné indépendamment et doit contenir les chemins non vides présents dans le snapshot. Le sync vérifie l'existence des fichiers upstream au SHA source, pas leur présence dans CookiList. Le test `tests/sync/test_icon_assets.py` rend visible ce drift côté PR CI : si un nouveau snapshot référence un fichier absent, vendoriser un asset approuvé dans une PR distincte, sans inventer ni remplacer le JSON généré. Un icon vide reste un fallback intentionnel ; les autres règles de secours UI restent inchangées. Ce test n'impose pas de couverture des icônes hors cuisine.

Les cinq fichiers sont ajoutés au précache du service worker. `CATALOG_REF7` continue de correspondre au SHA du catalogue (#67, `35573b4`) : aucune modification du snapshot, donc aucun changement de token. Le nouveau contenu du worker enclenche son update normale ; à son installation, les cinq nouvelles URLs deviennent cacheables hors ligne. Un client resté offline ou une installation interrompue garde le fallback existant. Les six conditionnements propres et les caches tiers ne changent pas. Le test VM `tests/icon-assets.test.mjs` simule une mise à jour asset-only avec le même token ; le test navigateur `tests/e2e/test_sw_catalog_refresh.py` vérifie également les cinq fichiers réels après le changement de token de sa fixture.

Aucun changement de sémantique ou mapping d'ingrédient, ni de quantités, catégories, aliases ou données utilisateur dans ce lot. Les futures corrections de mappings doivent passer par le resolver Core, les miroirs et un nouveau sync CI qualifié, séparément.
