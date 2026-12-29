# Nuit Calme

Nuit Calme est une liseuse web installable pour les fichiers EPUB et PDF. Elle permet de lire hors ligne, de retrouver sa progression et de conserver notes, statistiques et profils de lecture.

## Utilisation

- Ouvrir [Nuit Calme](https://slidou.github.io/nuit-calme/) dans un navigateur moderne.
- Importer les fichiers EPUB ou PDF depuis son appareil.
- Sauvegarder la bibliothèque via l’export ZIP intégré avant toute réinitialisation des données du navigateur.
- Le stockage de lecture repose sur IndexedDB. Les mises à jour normales du site ne requièrent pas de vider ce stockage.
- Pour un PDF sans défilement, choisir « Page entière » et 100 % dans les réglages de lecture. Les modes Largeur/Hauteur et le zoom peuvent nécessiter un défilement ; Ctrl+molette et le pincement conservent le point visé.

- Sélectionner un passage en EPUB ou PDF, puis choisir Souligner ou Note. Cliquer sur un surlignage existant permet d'y joindre une note ou de changer sa couleur sans créer de doublon. Les annotations restent disponibles dans le carnet.
- « Ressources ebooks », à côté des packs, présente des sites externes pour trouver de nouvelles lectures ; aucun téléchargement automatique.

## Architecture

Application web statique HTML/CSS/JavaScript :

- `index.html`, `css/` : interface et styles.
- `js/` : bibliothèque, lecteurs PDF/EPUB, persistance, sauvegardes et suivi.
- `vendor/`, `icons/` : dépendances locales, polices, licences et icônes.
- `sw.js`, `manifest.webmanifest` : installation et fonctionnement hors ligne.

Pour le développement local, servir la racine du projet via HTTP (par exemple avec un serveur HTTP local), plutôt que d’ouvrir directement le fichier HTML. Les tests et rapports de travail sont conservés séparément du dépôt public.

Voir [CHANGELOG.md](CHANGELOG.md) pour les dernières versions et [LICENSE](LICENSE) pour la licence du code. Les dépendances conservent leurs licences respectives.

