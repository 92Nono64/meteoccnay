# MétéoTrace CCNAY

Application web gratuite pour préparer les sorties : météo kilomètre par kilomètre sur votre trace GPX,
carte, points d'eau et services le long du parcours, suivi GPS.

👉 **Ouvrir l'application : https://VOTRE-NOM.github.io/meteotrace/**
*(remplacez cette adresse par la vôtre une fois la publication faite, voir plus bas)*

---

## Pour les adhérents : installer l'application sur son téléphone ou sa tablette

Rien à télécharger dans un store. On ouvre l'adresse ci-dessus une fois, puis on l'ajoute à l'écran d'accueil.

### Android (Chrome)
1. Ouvrez l'adresse de l'application dans **Chrome**.
2. Touchez le bouton **Installer** en haut de l'écran.
   S'il n'apparaît pas : menu **⋮** → **Installer l'application** (ou **Ajouter à l'écran d'accueil**).
3. L'icône **MétéoTrace** apparaît avec vos autres applications.

### iPhone / iPad (Safari obligatoire)
1. Ouvrez l'adresse de l'application dans **Safari** (pas Chrome ni Facebook).
2. Touchez le bouton **Partager** (carré avec une flèche vers le haut).
3. Faites défiler et touchez **Sur l'écran d'accueil**, puis **Ajouter**.
4. Lancez MétéoTrace depuis la nouvelle icône.

**Bon à savoir**
- L'application se met à jour toute seule : il n'y a jamais rien à réinstaller.
- La météo, les cartes et la recherche des points d'eau demandent une connexion Internet.
- Le GPS demande votre autorisation au premier usage. Votre position reste sur votre téléphone.

---

## Pour l'administrateur : publier sur GitHub Pages (une seule fois)

1. Créez un compte gratuit sur **https://github.com** (si ce n'est pas déjà fait).
2. Cliquez sur **+** (en haut à droite) → **New repository**.
   - *Repository name* : `meteotrace`
   - Cochez **Public** (obligatoire pour GitHub Pages en compte gratuit)
   - Cliquez sur **Create repository**.
3. Sur la page du dépôt vide, cliquez sur le lien **uploading an existing file**.
4. Décompressez le zip sur votre ordinateur, ouvrez le dossier, **sélectionnez tout son contenu**
   (`index.html`, `app.js`, `style.css`, `manifest.json`, `sw.js`, `README.md` et les dossiers `icons` et `vendor`)
   et glissez-le dans la page GitHub. ⚠️ Glissez le *contenu*, pas le dossier lui-même :
   `index.html` doit être à la racine du dépôt.
5. En bas, cliquez sur **Commit changes**.
6. Allez dans **Settings** → **Pages** (menu de gauche).
   - *Source* : **Deploy from a branch**
   - *Branch* : **main** et **/ (root)** → **Save**.
7. Attendez 1 à 2 minutes et rechargez la page : l'adresse s'affiche en haut,
   de la forme **https://VOTRE-NOM.github.io/meteotrace/**.
8. Modifiez ce README (icône crayon ✏️) pour y mettre la vraie adresse, et envoyez-la aux adhérents.

### Mettre à jour l'application plus tard
Dans le dépôt : **Add file** → **Upload files**, glissez les fichiers modifiés (ils remplacent les anciens),
puis **Commit changes**. Les téléphones des adhérents récupèrent la nouvelle version à la prochaine ouverture.

---
© 2026 S.NOVI@CCNAY · Météo : Open-Meteo · Données cartographiques : © contributeurs OpenStreetMap, OpenTopoMap, CyclOSM, Esri, IGN.
