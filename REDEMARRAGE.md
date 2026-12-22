# JARVIS ARCADE — brief de redémarrage

> À coller tel quel au début d'une nouvelle session. Ce document remplace la
> mémoire de la session précédente : il contient l'architecture visée, les
> constantes mesurées à ne pas re-dériver, et la liste des pièges déjà payés.

---

## 1. Ce qu'on construit

Une **borne d'arcade jouable sans manette** : la webcam filme, l'IA suit les
mains, le corps et le visage, et on joue avec. Elle tourne en salon sur un
mini PC branché à une télévision, et se déploie aussi en page statique sur
GitHub Pages.

Public visé : des invités qui n'ont jamais vu la borne et doivent pouvoir
jouer sans explication. Toute l'ergonomie découle de ça.

**Pile technique, non négociable :**

- ES modules natifs, **aucune étape de build**, aucun bundler. On ouvre
  `index.html` derrière un serveur statique et ça marche.
- MediaPipe Tasks Vision pour la détection (HandLandmarker, PoseLandmarker,
  FaceLandmarker).
- Three.js pour la 3D, Howler pour le son, `<canvas>` 2D pour le reste.
- Dépendances **copiées dans `js/vendor/`**, pas installées. Modèles et WASM
  récupérés par un script `npm run setup`, non versionnés.
- Node seulement pour les outils (serveur de dev, récupération d'assets,
  tests). Zéro dépendance de production.
- **Tout le code, tous les commentaires et toute l'interface en français.**
  Les commentaires expliquent *pourquoi*, jamais *quoi*.

---

## 2. Le bricolage à ne pas refaire

C'est la raison d'être de ce redémarrage. Ces huit points sont des défauts
réels de la version actuelle, diagnostiqués, pas des suppositions.

### 2.1 Un objet-dieu de 1318 lignes

`InputSystem.js` fait, à lui seul : ouverture de la caméra, cycle de vie du
worker, chargement des modèles, filtrage du signal, continuité d'identité des
joueurs, mesure du pincement, dessin des calques de debug, application des
paliers de qualité, calibration de profondeur, mémoire de détection, et mode
fantôme de test.

**À la place, cinq modules qui ne se connaissent que par leurs contrats :**

| Module | Responsabilité unique |
|---|---|
| `Camera` | obtenir un flux, changer sa définition, le libérer |
| `VisionSource` | images → landmarks bruts. Rien d'autre. |
| `Tracker` | landmarks bruts → joueurs stables (identité, filtres, gestes) |
| `DebugOverlay` | dessiner ce que l'IA voit, désactivable |
| `InputSystem` | assembler les quatre et exposer `players` |

Si un fichier de cette couche dépasse ~300 lignes, c'est qu'il fait deux
choses.

### 2.2 Deux chemins d'inférence qui font la même chose

Le worker (`vision.worker.js`) et le thread principal (`_createLandmarkers`,
`_loadLandmarker`, `_runDetectors`) implémentent chacun le chargement
paresseux par modèle, le repli GPU→CPU et le repli local→CDN. Toute
correction doit être écrite deux fois, et seul le chemin worker est
réellement testé.

**Une seule implémentation.** Le worker est le chemin normal ; si
`OffscreenCanvas` ou `createImageBitmap` manquent, on dégrade en affichant un
message, on ne maintient pas un second moteur en secret.

### 2.3 Des alias « compat historique » jamais nettoyés

`Game` expose `this.engine` **et** `this.game` qui pointent sur le même
objet, parce que les premiers jeux écrivaient `this.game`. L'objet joueur
porte des champs commentés « compat historique ». Quarante fichiers
dépendent maintenant des deux conventions.

**Un seul nom par chose, décidé une fois.** Aucun alias de compatibilité
dans un projet qui n'a pas d'utilisateurs externes : on renomme partout.

### 2.4 Deux sources de vérité pour les mêmes réglages

`Config.js` fixe la définition de caméra, la définition d'analyse, le nombre
d'images par seconde — et `Quality.js` les écrase par palier, le palier le
plus haut étant « dérivé de CONFIG ». Lire une valeur effective demande de
savoir quel palier est actif.

**Les paliers sont la seule source.** `CONFIG` ne contient plus que ce qui ne
varie pas (chemins, seuils de geste, durées d'ergonomie) ; tout ce qui
s'adapte à la machine vit dans les paliers, et un seul endroit répond à
« quelle est la définition d'analyse en ce moment ».

### 2.5 Du code mort dans le dépôt

`legacy/` contient treize prototypes abandonnés. Trois jeux
(`MenuPaper.js`, `NeonBlade.js`, `SquirrelGame.js`) sont sur le disque mais
commentés dans le catalogue. `js/games/utils_2d.js` a survécu à son dernier
utilisateur.

**Rien de mort dans le dépôt.** Git garde l'historique ; c'est son travail.
Un prototype qu'on veut revoir se retrouve par `git log`.

### 2.6 Trois quasi-copies pour appliquer les détections

`_applyHands`, `_applyPose` et `_applyFace` font chacun, à leur manière :
miroir des coordonnées, conversion normalisé→écran, attribution au joueur le
plus proche, filtrage, écriture dans l'objet joueur, dessin du debug. Les
trois ont divergé.

**Un seul pipeline paramétré par type de détection.** La conversion de
coordonnées, en particulier, n'existe **qu'à un seul endroit** — voir 2.7.

### 2.7 Les conversions de coordonnées éparpillées

Le bug du masque d'écureuil qui ne suivait pas le visage venait de là : ce
jeu faisait sa propre conversion normalisé→pixels en DOM, alors que tout le
reste passait par le canvas. Trois systèmes de coordonnées coexistent
(normalisé MediaPipe, canvas virtuel, pixels DOM) et la conversion est
réécrite à la demande.

**Une seule fonction convertit, et le miroir y est inclus.** Aucun jeu n'a le
droit de toucher à un landmark normalisé : il reçoit des pixels écran.

### 2.8 Aucun test dans le dépôt

Toute la vérification de la version actuelle vivait dans des scripts
Playwright jetables, hors du dépôt. Ils sont perdus. À chaque session, il
faut les réécrire avant de pouvoir vérifier quoi que ce soit.

**Le harnais de test est un livrable de premier jour**, versionné, lancé par
`npm test`. Voir section 6.

---

## 3. Architecture visée

```
index.html
style.css                  (découpé : base / interface / curseur / jeux)
js/
  main.js                  point d'entrée, expose window.jarvis pour le debug
  core/
    Config.js              constantes qui ne varient pas
    Theme.js               couleurs, polices, couleurs de joueur
    Engine.js              boucle, chargement des jeux, orchestration
    Display.js             les quatre calques, LA conversion de coordonnées
    Game.js                classe de base + contrat setup()
    GameRegistry.js        auto-déclaration des jeux
    AudioManager.js
    Stats.js
    Quality.js             paliers, seule source des réglages adaptatifs
  input/
    InputSystem.js         assemblage, expose players
    Camera.js              flux webcam
    VisionSource.js        interface commune des sources de détection
    MediapipeSource.js     implémentation worker
    vision.worker.js       worker CLASSIQUE (voir piège 5.1)
    FallbackSource.js      souris + clavier, même contrat
    Tracker.js             identité, filtres, gestes
    filters.js             filtre 1 €, hystérésis
    CursorController.js    curseur de survol
    DebugOverlay.js        tracés de debug
  capture/                 photo + vidéo (FrameComposer, VideoRecorder, Studio)
  ui/                      Header, GameOverModal, CaptureGallery
  games/
    index.js               catalogue = ordre des imports
    Template.js            modèle à copier
    shared.js              boîte à outils de dessin
    …un fichier par jeu
  vendor/                  three, howler, vision_bundle (copiés)
scripts/
  fetch-assets.mjs         npm run setup
  serve.mjs                npm start [port]
tests/
  run.mjs                  npm test
  …un scénario par fichier
```

### Le contrat du joueur — à figer avant d'écrire le premier jeu

C'est **la** décision structurante. Tout ce qui est en dessous peut changer
(MediaPipe, souris, Kinect) tant que cet objet garde sa forme.

```js
{
  id: 0,                            // 0 ou 1
  detected: false,                  // une source voit-elle ce joueur ?
  source: 'none',                   // 'hand' | 'pose' | 'mouse' | 'kinect'

  x: 0, y: 0,                       // point de pointage, EN PIXELS ÉCRAN
  z: 0,                             // profondeur estimée, 0 si inconnue
  velocity: { x: 0, y: 0, speed: 0 },  // pixels/seconde, lissée

  isClicking: false,                // pincement, main fermée, clic souris
  indexTip:   { x, y },             // en pixels écran
  handCenter: { x, y },             // en pixels écran

  // Landmarks, DÉJÀ convertis en pixels écran et démiroités.
  // null si le détecteur correspondant n'est pas actif.
  handLandmarks: null,
  poseLandmarks: null,
  faceLandmarks: null
}
```

Trois règles qui en découlent :

1. **Aucun jeu ne lit de coordonnée normalisée.** La couche d'entrée convertit.
2. **Aucun jeu ne sait quelle source l'alimente.** C'est ce qui permettra de
   brancher la Kinect sans toucher à un seul jeu (section 7), et c'est déjà
   ce qui fait marcher le mode souris.
3. **`velocity` est fournie, jamais recalculée par un jeu.** Plusieurs le
   faisaient, mal, chacun à sa façon.

### Le contrat du jeu

```js
registerGame({
  id: 'mon_jeu',
  name: 'MON JEU',
  icon: '🎯',
  color: '#8fa6b8',
  players: 1,                       // 1 ou 2 : fixe le coût de détection
  description: 'Une ligne, lisible par un invité.',
  create: (engine) => new MonJeu(engine)
});

class MonJeu extends Game {
  enter()  { this.setup({ hands: true, cameraMode: 'vignette' }); }
  update(dt) {}
  render(display) {}
  exit()   {}
}
```

`setup()` déclare quels détecteurs le jeu veut. **Ce qu'un jeu ne demande
pas n'est pas chargé et ne tourne pas** : c'est le levier de performance le
plus efficace du projet, il ne doit jamais être contourné.

---

## 4. Les constantes mesurées — à reprendre telles quelles

Ces valeurs ont été réglées à l'usage, sur une vraie borne. Les re-dériver
coûterait des heures et donnerait moins bien.

### Détection

| Réglage | Valeur | Pourquoi |
|---|---|---|
| Définition d'analyse | 384 × 288 | Au-delà, on paie sans gagner en précision. |
| Définition caméra | 960 × 540 | Décoder du 1280×720 pour analyser en 384×288 coûte plus cher que tout le reste. |
| Inférences par seconde | 30 | Le rendu vise 60 fps et réutilise la dernière détection. |
| Part de temps max pour l'IA | 0,45 | `detectForVideo` est **synchrone** : au-delà, le jeu saccade. |
| Détecteurs | un par cycle, en alternance | Deux inférences dans la même frame la bloquent deux fois. |
| Seuil d'image statique | 0,9 (sur 255) | Vignette 32×24 en niveaux de gris : quelques dizaines de µs contre des dizaines de ms d'inférence. |
| Analyse forcée au bout de | 500 ms | Garde-fou : un seuil mal réglé ne doit jamais figer le suivi. |

### Filtrage et pointage

| Réglage | Valeur | Pourquoi |
|---|---|---|
| Filtre | 1 € (Casiez, Roussel & Vogel 2012) | Un lissage à coefficient fixe ne peut pas être à la fois stable à l'arrêt et réactif en mouvement. |
| Coupure au repos | 0,6 → 3,2 Hz | Les deux extrémités du curseur de réactivité. |
| Beta | 0,012 | Réactivité à la vitesse. |
| Compensation de latence | 90 ms, plafonnée au coût d'une analyse | `position += vitesse × avance`. Sans plafond, un geste brusque envoie le curseur au-delà de la main. |
| Pincement fermé / ouvert | 0,42 / 0,62 | **En part de main**, jamais en pixels — voir piège 5.2. |
| Images perdues tolérées | 6 | Le curseur ne doit pas disparaître au moindre raté de l'IA. |
| Pénalité de réattribution | 0,55 | Continuité d'identité par proximité, pas par moitié d'écran. |

### Ergonomie du curseur

| Réglage | Valeur | Pourquoi |
|---|---|---|
| Temps de survol | 1000 ms | 1200 était ressenti comme une attente. |
| Rayon d'aimantation | 64 px | Les gouttières entre les cartes étaient des trous où le pointeur tombait. |
| Tolérance de perte de cible | 320 ms | La jauge **redescend** au lieu de s'effondrer : le tremblement ne fait plus tout recommencer. |
| Délai d'armement | 900 ms | Après un clic ou un changement d'écran. Sans lui, quitter un jeu relançait aussitôt la carte sous le doigt. |
| Delta time max | 1/20 s | Un retour d'onglet fait sinon exploser la physique de tous les jeux. |

### Paliers de qualité

Quatre paliers (élevée / allégée / économe / minimale) qui font varier
ensemble : définition caméra, définition d'analyse, images par seconde,
largeur du retour caméra, tracés de debug.

Déclencheurs mesurés : descendre si fps < 45 ou inférence > 130 ms pendant
3 cycles ; remonter si fps > 55 et inférence < 60 ms pendant 20 cycles ;
8 cycles de chauffe, 5 de repos après changement.

**Le point crucial, à garder absolument :** après chaque descente, on
revérifie la métrique qui l'a déclenchée. Si elle ne s'est pas améliorée
(fps non supérieur à +3, inférence non inférieure à 88 % de l'ancienne), le
goulot est ailleurs — on **remonte** et on renonce à redescendre pour cette
raison. Sans ça, une machine lente pour une raison étrangère à la vision
dégringole jusqu'au palier minimal sans rien y gagner, et le joueur se
retrouve avec une image dégradée pour rien.

---

## 5. Les pièges déjà payés

### 5.1 Le worker de vision doit être **classique**, surtout pas `type: 'module'`

MediaPipe charge son runtime WASM par `importScripts()`, interdit dans un
worker module. Le bundle ES est donc chargé par `import()` dynamique, lui
autorisé dans un worker classique.

### 5.2 Le pincement se mesure en part de main, jamais en pixels

C'était la cause du « pointage au doigt impossible ». Une main au fond de la
pièce occupe deux fois moins d'image ; avec un seuil absolu, elle est
considérée comme pincée **en permanence**, donc `isClicking` est toujours
vrai, donc le moindre survol déclenche un clic instantané.

On divise la distance pouce-index par la longueur de la paume
(poignet → base du majeur). Index tendu : autour de 0,7. Vrai pincement :
sous 0,3.

### 5.3 Seul un pincement **commencé en visant** valide

Front montant obligatoire : `isClicking && !étaitEnTrainDeCliquer`. Arriver
sur un bouton la main déjà fermée ne doit rien déclencher — c'est le cas
typique de la main qui revient vers l'écran, repliée.

### 5.4 Choisir le délégué, ne pas le fixer

`delegate: 'GPU'` codé en dur était la cause de la lenteur sur le mini PC :
cette machine n'a qu'un WebGL **logiciel** (SwiftShader, llvmpipe), où le
CPU va beaucoup plus vite. Mesuré : 1,4 analyse/s en GPU émulé contre 14/s
en CPU, soit **dix fois**.

On interroge `WEBGL_debug_renderer_info` et on cherche
`/swiftshader|llvmpipe|softpipe|basic render|software/i` dans le nom de la
carte. Si ça correspond : CPU.

### 5.5 Ne jamais relire les pixels du canvas d'analyse avant `detectForVideo`

Le canvas sert de texture GPU ; un `getImageData()` juste avant crée un point
de synchronisation dont l'inférence ne revient pas — **MediaPipe se fige**.
La vignette de détection d'image statique doit être tirée de l'`ImageBitmap`
source, jamais du canvas d'analyse.

### 5.6 Ne pas analyser deux fois la même image de caméra

Sans `requestVideoFrameCallback`, la boucle de rendu analyse la même image
plusieurs fois à 60 fps contre 30 fps de caméra : la moitié du travail est
jetée.

### 5.7 `background` en CSS écrase `background-image`

La jauge de survol, dessinée en `background-image: linear-gradient(...)`,
était invisible : une règle `background: var(--surface-2)` placée plus loin
dans le fichier réinitialisait l'image. Raccourci CSS, cascade, même
spécificité. Un argument de plus pour découper la feuille de style au lieu
d'empiler des sections numérotées.

### 5.8 L'aimantation doit vérifier le premier plan

Comparer des rectangles ignore l'empilement : le curseur visait des boutons
cachés derrière une surcouche (la pellicule photo ouverte par-dessus la
modale). On confirme avec `document.elementFromPoint` au centre du candidat.

### 5.9 Les rectangles des cibles se mesurent une fois par écran

Les lire à chaque frame force autant de recalculs de mise en page. C'est
précisément ce que coûtait l'ancien masque DOM. On invalide au changement
d'écran et au redimensionnement.

### 5.10 Un changement d'écran désarme le curseur et invalide le cache

Un seul point d'entrée (`engine.screenChanged()`) appelé par le chargement de
jeu, la modale de fin et la pellicule. Trois endroits l'oubliaient.

### 5.11 MediaPipe exige des horodatages strictement croissants

`lastTs = Math.max(Math.round(ts), lastTs + 1)`. Sinon l'inférence rejette
silencieusement les images.

---

## 6. Le harnais de test, livrable de premier jour

Playwright et Chromium sont préinstallés dans l'environnement cloud :
`require('playwright')` et `chromium.launch()` marchent sans options. **Ne
pas lancer `playwright install`.**

La caméra se simule avec `--use-fake-device-for-media-stream` : Chromium
produit une mire animée, assez pour que MediaPipe détecte quelque chose et
pour que tout le pipeline tourne.

`npm test` doit couvrir, dès le premier jour :

1. **Fumée** : la page charge, aucune erreur console, le menu s'affiche.
2. **Catalogue** : chaque jeu s'ouvre, tourne deux secondes, se quitte, sans
   erreur. C'est le test qui rapporte le plus pour le moins d'effort.
3. **Curseur** : survol → jauge qui monte → clic ; sortie de cible → jauge
   qui redescend ; désarmement après changement d'écran ; aucun clic sous une
   surcouche.
4. **Détection** : en caméra simulée, compter les analyses sur 15 secondes et
   vérifier qu'on dépasse un plancher. C'est ce test qui a révélé le facteur
   dix du délégué.
5. **Qualité** : forcer une machine lente et vérifier que le palier remonte
   quand la descente n'a rien apporté.
6. **Capture** : une photo et une vidéo produisent un fichier non vide.

Deux leçons de l'écriture de ces tests :

- Un échec de test n'est pas forcément un bug produit. Trois de mes premiers
  échecs étaient des erreurs de test : des coordonnées « à côté de la carte »
  qui tombaient dans la carte voisine, une vérification de sortie de cible
  faite **dans** la fenêtre de tolérance de 320 ms, un déplacement censé être
  direct alors que le curseur filtré glisse. Vérifier l'hypothèse du test
  avant d'accuser le code.
- Le serveur de dev prend un port en argument (`npm start 8123`). Les tests
  doivent utiliser un port dédié, pas le défaut.

---

## 7. La porte Kinect — validée sur la borne

Une Kinect One (v2) est disponible, et le mini PC tourne sous **Windows 11**.
La voie est donc praticable : le squelette de la v2 n'existe que dans le SDK
Windows (25 articulations, 6 personnes, 30 Hz, état de main
ouverte/fermée/lasso), et sous Linux `libfreenect2` n'aurait donné que
profondeur et couleur, sans squelette.

**Ne rien coder pour elle avant le jalon 4** (section 9). Mais l'existence de
cette source est la justification principale du contrat du joueur : si le
contrat tient, la Kinect devient un `VisionSource` de plus, à côté de
MediaPipe et de la souris, et **aucun jeu n'est à retoucher**.

### Ce que la Kinect apporterait

**Quinze des dix-sept jeux ne lisent que `indexTip`, `handCenter`,
`isClicking` et `poseLandmarks`** — tout ce que la Kinect fournit
nativement, y compris l'état de main qui remplacerait le pincement mesuré en
2D. Ces quinze jeux tourneraient **sans aucune inférence MediaPipe**. Seuls
Grimaces et Noisettes auraient encore besoin du maillage facial.

S'y ajoutent l'identité de six personnes suivie nativement (la machinerie
d'ancrage par proximité devient inutile), de vraies orientations
d'articulations en 3D pour Statue, et le pointage par rayon épaule→main, bien
plus naturel à deux mètres qu'une recopie de la position de la main.

### Statut réel sous Windows 11, à décembre 2026

Le SDK 2.0 **n'a jamais été certifié pour Windows 11** — la page de
téléchargement ne mentionne que Windows 10, même après sa republication en
juillet 2024. Mais il fonctionne en pratique : des utilisateurs rapportent
une installation propre réussie sous Windows 11 26H2, et un rapport d'octobre
2026 confirme la détection du capteur ainsi que **profondeur et squelette
fonctionnels** sous Windows 11 x64.

Deux obstacles connus, à anticiper :

1. **Échecs de connexion USB** — le correctif rapporté par plusieurs
   utilisateurs est de désactiver les *améliorations audio* (« Audio
   Enhancements ») du microphone Kinect dans les paramètres de son. Contre-
   intuitif, mais c'est le remède qui revient le plus souvent.
2. **Le flux couleur n'apparaît pas comme webcam standard.** Confirmé : des
   utilisateurs voient le capteur fonctionner dans Kinect Studio sans pouvoir
   l'exposer à `getUserMedia`, Windows conservant le pilote du SDK au lieu du
   pilote UVC de 2018. **Ce n'est donc pas un contournement mais la seule
   voie** : le pont doit diffuser lui-même le flux couleur, réduit en JPEG,
   ce qui a de toute façon l'avantage de faire partager un unique repère au
   squelette et à l'image via le `CoordinateMapper` du SDK.

### Ordre des vérifications, avant toute ligne de code

1. Installer **uniquement** le Kinect for Windows SDK 2.0 (installation
   propre : les rapports de réussite insistent sur l'absence d'autres
   paquets Kinect).
2. Lancer le **Kinect Configuration Verifier** : il teste le contrôleur USB,
   la bande passante réelle et le GPU. C'est le juge de paix, en cinq
   minutes.
3. Si l'USB échoue : désactiver les améliorations audio du micro Kinect, puis
   réessayer. Le capteur exige un contrôleur USB 3.0 pour lui seul (Intel et
   Renesas passent, beaucoup d'ASMedia et de Fresco Logic échouent) et une
   carte compatible DirectX 11.
4. Ouvrir l'exemple *Body Basics*, reculer à 2,5 m. Squelette propre = feu
   vert.

Et le rappel qui conditionne l'architecture : le navigateur ne peut pas
parler à la Kinect, WebUSB ne gérant pas les transferts isochrones. Il faut
un processus local — en **C#**, le SDK étant natif .NET — qui expose un
WebSocket à 30 Hz.

### Constaté sur la borne, décembre 2026

**Le suivi du squelette fonctionne, et il capte bien.** C'est le seul test
qui décidait du projet : la voie Kinect est validée sur cette machine.

Cinq faits acquis au passage, qui évitent de repayer la mise en route :

- **Le contrôleur USB est un Intel USB 3.10 eXtensible.** C'est la marque qui
  passe : le risque principal de l'opération n'existe pas sur cette machine.
- **Le SDK 2.0 s'installe et lie son pilote sous Windows 11.** La catégorie
  « Kinect sensor devices » apparaît dans le Gestionnaire de périphériques,
  ce qui suffit à confirmer que le pilote est associé.
- **Aucun voyant ne s'allume sur le capteur au branchement.** Sur la v2, la
  lumière avant reste éteinte tant qu'aucune application n'ouvre le capteur.
  Le voyant à surveiller est celui du bloc d'alimentation de l'adaptateur.
- **Visible côté système mais « not connected » côté application : regarder
  l'alimentation, pas le pilote.** Microsoft documente que sur l'alimentation
  USB seule, le capteur s'énumère et reste *minimalement fonctionnel*, et
  qu'il lui faut le secteur pour l'être pleinement. Ce symptôme en ciseaux
  est à rapprocher de l'alimentation avant toute piste logicielle.
- **Le Kinect Configuration Verifier n'est pas un programme.** C'est la
  première entrée dans l'application **SDK Browser v2.0**. Le chercher par
  son nom dans le menu Démarrer ne donne rien et laisse croire à une
  installation incomplète.

---

## 8. Catalogue de jeux

Dix-sept jeux existent dans la version actuelle et méritent d'être repris,
groupés comme ceci dans le menu (l'ordre des imports fait l'ordre
d'affichage) :

- **Adresse et précision** — Fil électrique (suivre un tracé sans le
  toucher), Corde & bille.
- **Duels à la main** — Frappe (vitesse du poing), Air hockey, Bulles,
  Fruits, Casse-briques néon.
- **Corps entier** — Statue (reproduire une pose, par **angles de membres**,
  pas par positions), Gardien (arrêter des ballons avec le corps entier),
  1·2·3 Soleil, Esquive laser, Envahisseurs, Flappy accroupi.
- **Réflexion et visage** — Grimaces, Dalles de mémoire, Shuriken,
  Noisettes (masque d'écureuil, bouche ouverte).

Deux principes de conception tirés de l'usage :

- **Noter l'orientation, pas la position.** Statue compare des angles de
  membres : un joueur grand et un joueur petit réussissent la même pose.
  Comparer des positions ne marche pas.
- **Un membre invisible n'est pas un échec.** Si une articulation a une
  visibilité faible, elle est **exclue** du score, pas comptée comme ratée.
  Il faut un minimum de membres visibles pour juger, sinon on ne juge pas.

---

## 9. Ordre de construction

Chaque jalon est vérifiable avant de passer au suivant.

1. **Socle** — `index.html`, boucle, les quatre calques d'affichage, la
   conversion de coordonnées unique, le thème. Un rectangle bouge à 60 fps.
2. **Entrées en mode souris** — contrat du joueur complet, alimenté à la
   souris et au clavier. Le curseur de survol marche. **Aucune IA à ce
   stade.** Tout le reste se construit dessus, et le mode souris restera le
   chemin de test rapide.
3. **Source MediaPipe** — worker, chargement paresseux, choix du délégué,
   filtre 1 €, identité stable. Le test de détection passe.
4. **Trois jeux de familles différentes** — un à la main, un corps entier, un
   visage. C'est là qu'on découvre si le contrat du joueur tient. S'il ne
   tient pas, on le corrige **maintenant**, avant quatorze autres jeux.
5. **Harnais de test complet** (section 6).
6. **Paliers de qualité**, avec la vérification de l'utilité d'une descente.
7. **Capture photo/vidéo**, pellicule.
8. **Les quatorze jeux restants.**

---

## 10. Conventions

- Branche de travail `claude/<sujet>`, commits sur `main` quand c'est
  demandé.
- Messages de commit en français, à l'impératif, décrivant l'effet pour le
  joueur (« Rend le pointage au doigt utilisable »), pas la mécanique
  (« Refactorise CursorController »).
- **Jamais d'identifiant de modèle** dans un message de commit, un
  commentaire de code ou quoi que ce soit poussé dans le dépôt.
- Pas de *pull request* sans demande explicite.
- `README.md` tenu à jour : il doit permettre à quelqu'un d'autre de lancer
  la borne.

---

## 11. Décisions actées et plan de portage

**Les jeux sont portés, pas réécrits.** Ils représentent le gros du travail
et ils sont sains. Les dix-sept fichiers sont repris tels quels et adaptés au
nouveau contrat.

**Le mini PC tourne sous Windows 11**, donc la Kinect reste au programme
(section 7) — et le WebGL logiciel de cette machine est bien une fatalité
matérielle, d'où l'importance du choix automatique de délégué (piège 5.4).

**La question « page web ou processus local » ne se pose pas :** c'est les
deux, par construction. GitHub Pages reste la version webcam, autonome et
sans installation ; la borne du salon ajoute le pont Kinect en local. C'est
exactement ce que le contrat du joueur permet — une source de plus, aucun jeu
modifié. Si le contrat ne permettait pas ça, il serait mal conçu.

### Ampleur réelle du portage, mesurée sur le dépôt

Le portage est **estimable et petit**. Trois catégories, rien d'autre :

| À faire | Ampleur | Nature |
|---|---|---|
| Renommer `this.game` en `this.engine` | **300 occurrences dans 22 fichiers** | Purement mécanique, un `sed` par fichier. |
| Supprimer les lectures de landmarks normalisés | **9 appels dans 6 jeux** | Le vrai travail. Voir ci-dessous. |
| Retirer le miroir du code des jeux | **2 endroits** | `NutsGame.js:117` et `faceMask.js:33` appliquent `1 - x` eux-mêmes. |

Les six jeux qui lisent encore du normalisé, via `player.pose.raw` ou
`player.face.raw` : **FlappySquat, GrimaceRush, LaserDodge, NeonInvaders,
NutsGame, RedLight**. Sous le nouveau contrat, ils reçoivent
`poseLandmarks` / `faceLandmarks` **déjà convertis en pixels écran et
démiroités** ; leurs conversions internes disparaissent au lieu d'être
réécrites. Le code net devrait diminuer.

Deux observations qui confirment que le contrat est le bon découpage :

- **`shared.js` n'a rien à changer.** `pointerOf()` et `palmOf()` abstraient
  déjà exactement ce que le contrat formalise. C'est la preuve que
  l'abstraction était juste — elle n'avait simplement pas été appliquée
  partout.
- **`FlappySquat` lit déjà `inputPlayer.poseLandmarks || inputPlayer.pose.raw`.**
  Le champ du nouveau contrat existe donc en partie, avec un repli vers
  l'ancien. Le portage consiste surtout à supprimer la branche de droite dans
  tout le projet.

### Où porter dans l'ordre de construction

Les trois jeux du jalon 4 (section 9) sont choisis parmi les cas difficiles,
pas les faciles : **un jeu à la main** (Fil électrique), **un jeu corps
entier qui lit des landmarks bruts** (RedLight ou NeonInvaders) et **un jeu
de visage** (Noisettes, qui portait le bug du masque). Si le contrat survit à
ces trois-là, les quatorze autres suivent sans surprise.
