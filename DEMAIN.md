# JARVIS ARCADE — tout ce qu'il faut pour jouer

> Une page, rien d'autre à savoir. Pour la documentation technique, voir
> `REDEMARRAGE.md` ; pour l'inventaire du projet, `README.md`.

---

## 1. Démarrer

Double-clic sur **`demarrer.bat`**, à la racine du projet. C'est tout.

```cmd
demarrer.bat          le laboratoire de réglage
demarrer.bat jeu      la borne
demarrer.bat stop     tout arrêter
```

Le script arrête ce qui tourne déjà, met à jour le dépôt, lance le pont
Kinect, lance le serveur, **attend que le pont réponde**, puis ouvre la page.

Il trouve le projet tout seul : son propre dossier, puis `JARVIS_DIR`, puis
`C:\jarvis`, puis le profil utilisateur. On peut donc le laisser sur le
Bureau.

### Ce que les deux fenêtres doivent afficher

| fenêtre | signe que tout va bien |
|---|---|
| **JARVIS - pont Kinect** | `Version du pont : 2`, puis `30 images/s · 1 corps suivi(s)` |
| **JARVIS - serveur** | l'adresse du site |

Si le pont affiche `0 corps suivi(s)`, c'est qu'il ne voit personne : reculer
à deux mètres, se mettre face au capteur.

---

## 2. Jouer

### Choisir un jeu

**À la main**, depuis le menu :

- **pointer** une carte — un curseur la désigne et une jauge apparaît ;
- **pincer** (fermer la main) pour lancer tout de suite ;
- ou **garder la main dessus** une seconde : la jauge se remplit et le jeu
  part au bout.

Deux protections sont en place. La jauge repart de zéro dès que le curseur
change de cible, donc promener sa main ne lance rien d'autre que ce sur quoi
on s'arrête. Et un pincement **commencé avant** d'arriver ne compte pas : en
quittant un jeu la main repliée, on ne relance pas aussitôt le suivant ; il
faut rouvrir la main puis la refermer.

Tout le menu répond à la main, pas seulement les cartes — filtres, pages,
« au hasard », et jusqu'aux boutons de l'en-tête.

Le clavier reste disponible : flèches, Entrée, `←` `→` aux bords pour
changer de page.

### Pendant une partie

| touche | effet |
|---|---|
| `G` | **joueur fantôme** : un second joueur, symétrique du premier, pour éprouver seul les jeux à deux |
| `V` | change la vue du retour vidéo |
| `C` | photo |
| `R` | vidéo |
| `O` | Éteint l'image de fond. Sert à MESURER : si la cadence monte nettement sans elle, le calque du retour caméra est en cause. |
| `K` | bascule Kinect / webcam |
| `I` | diagnostic — la section **BUDGET D'IMAGE** dit où part le temps |

En mode Kinect, le retour vidéo montre **l'image du capteur** : on se voit,
donc on sait où l'on se tient. Elle n'est volontairement pas miroitée —
c'est ce qui fait tomber le curseur sur la main qu'on voit.

---

## 3. Le laboratoire — `labo.html`

Tout tient sur un écran, sans défilement. À gauche la vue principale, à
droite les mesures, en bas le journal.

### Les couleurs

| couleur | ce que c'est |
|---|---|
| **rose** — un cercle avec une croix, marqué « curseur P1 » | la position exacte que reçoivent les jeux |
| **cyan** | le squelette — 33 points, la Kinect en donne 21 |
| **orange** | la main — 21 points |
| **vert** | le visage — 468 points, la Kinect en donne 15 |

### Les boutons qui servent vraiment

- **les calques** (`squelette`, `mains`, `visage`) n'éteignent pas que le
  tracé : ils **arrêtent le modèle**. Le travailleur ne lance qu'un modèle
  par image, à tour de rôle ; couper une famille rend son rythme aux autres.
  C'est le levier le plus direct contre la lenteur de MediaPipe.
- **forcer CPU** / **forcer GPU** : bascule, laisse tourner dix secondes,
  relis les coûts. Sur l'iGPU Intel de la borne, le CPU a déjà été mesuré
  deux à six fois plus rapide sur le visage.
- **réétalonner le délégué** : remesure et retient le meilleur. Ne chronomètre
  que les mains, pour ne pas recharger trois modèles.
- **miroir** : par défaut coupé en Kinect, actif en webcam. Le bouton garde
  la main dès qu'on y touche.

### Les lignes qui expliquent un défaut

- **pointage** : `suivi` ou `figé (main perdue)`. Figé, le curseur garde sa
  dernière position au lieu de sauter.
- **trame visage** : `fraîche` ou `maintenue (suit la tête)`. Maintenue, le
  capteur n'a pas renvoyé de visage et le masque suit la tête du squelette.
- **joueurs détectés** : `n sur m corps`. Deux corps pour une personne
  expliqueraient deux curseurs.

---

## 4. Quand ça ne va pas

| ce qu'on voit | ce que c'est | quoi faire |
|---|---|---|
| `EADDRINUSE: address already in use` | un serveur oublié garde le port | `demarrer.bat stop`, puis relancer |
| La page dit « webcam » alors que la Kinect est branchée | la page a été ouverte avant que le pont réponde | fermer la page, relancer `demarrer.bat` |
| Le squelette est décalé sur l'image | deux caméras superposées | vérifier que le mode affiché est bien `kinect` |
| Le pont dit `0 corps suivi(s)` | le capteur ne voit personne | reculer à deux mètres, face au capteur |
| Tout est lent en webcam | trois modèles se partagent une image sur trois | couper `visage` et `squelette` dans le laboratoire |
| Le visage part dans un coin | un point aberrant du capteur | **recompiler le pont** : fermer sa fenêtre, relancer `demarrer.bat` |

---

## 5. Vérifier que rien n'est cassé

```cmd
npm test
```

Douze suites, dont les épreuves du pointage, du retour vidéo, du menu à la
main et du joueur fantôme. Elles démarrent le serveur et un faux pont toutes
seules : aucune Kinect n'est nécessaire.

---

## 6. Les limites connues du capteur

Ce ne sont pas des défauts à corriger, mais des faits avec lesquels composer.

- **Pas d'articulations de doigts.** La Kinect donne trois points par main —
  poignet, paume, bout. Les vingt et un points sont imités à partir de là,
  et l'état ouvert/fermé vient du capteur, pas de la géométrie.
- **Un visage très pauvre.** Quinze points sur quatre cent soixante-huit,
  dont les deux coins de bouche qui, eux, viennent directement du capteur.
  Assez pour les grimaces, pas pour un masque détaillé.
- **Le moteur de visage décroche souvent** — un cinquième des images. Le pont
  maintient alors la dernière trame quatre dixièmes de seconde, et le masque
  suit la tête du squelette pendant ce temps.
- **Le pincement a du retard**, parce qu'il est calculé sur l'image de
  profondeur. Les jeux qui demandent de pincer une cible gardent le sillage
  du pointeur pour retrouver ce qui était visé.
