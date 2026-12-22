/**
 * CONFIGURATION CENTRALE
 * Tous les réglages "magiques" du projet sont ici, plus besoin de les
 * chercher au fond d'un fichier.
 */
export const CONFIG = {
    /* --- VISION (MediaPipe) --- */
    vision: {
        // Version des modules MediaPipe : doit rester alignée sur
        // js/vendor/vision_bundle.js et sur scripts/fetch-assets.mjs
        version: '0.10.22-rc.20250304',

        // Fichiers locaux, récupérés par `npm run setup`
        wasmPath: 'assets/wasm',
        models: {
            hand: 'assets/models/hand_landmarker.task',
            pose: 'assets/models/pose_landmarker_lite.task',
            face: 'assets/models/face_landmarker.task'
        },

        // Repli automatique si les fichiers locaux sont absents — le cas
        // d'un déploiement statique (GitHub Pages) où ils ne sont pas
        // versionnés. Passez à false pour un fonctionnement 100 % hors ligne.
        useCdnFallback: true,
        cdn: {
            wasm: 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@VERSION/wasm',
            models: {
                hand: 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
                pose: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task',
                face: 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task'
            }
        },

        // 'GPU' est beaucoup plus rapide, 'CPU' est le repli si WebGL fait
        // défaut. 'auto' garde le GPU, sauf quand le navigateur n'a qu'un
        // WebGL logiciel (SwiftShader, llvmpipe) : là, le CPU va plus vite.
        delegate: 'auto',

        // Définition demandée à la webcam. Inutile de décoder du 1280×720
        // pour en tirer une analyse en 384×288 et un décor atténué : sur une
        // machine modeste, ces pixels coûtent plus cher que tout le reste.
        camera: { width: 960, height: 540 },

        // Mesure la machine et adapte les réglages ci-dessus (voir
        // js/core/Quality.js). Passez à false pour figer la qualité.
        autoQuality: true,

        // Nombre d'inférences par seconde. Le rendu vise 60 fps :
        // on réutilise simplement la dernière détection entre deux analyses.
        maxFps: 30,

        // Part maximale du temps que l'IA a le droit de consommer.
        // `detectForVideo` est SYNCHRONE : pendant qu'il tourne, plus rien
        // ne s'affiche. Au-delà de cette part, on espace les analyses —
        // mieux vaut un suivi un peu moins fréquent qu'un jeu qui saccade.
        maxLoadRatio: 0.45,

        // Un seul détecteur par cycle quand plusieurs sont actifs : ils
        // s'alternent au lieu de bloquer la frame l'un après l'autre.
        roundRobin: true,

        // Nombre de personnes suivies. Déduit du jeu chargé (1 ou 2) :
        // suivre deux mains coûte deux fois plus cher qu'une seule.
        defaultPlayers: 1,

        // Résolution de l'image envoyée à l'IA (plus petit = plus rapide)
        analysisWidth: 384,
        analysisHeight: 288,

        // Image quasi identique à la précédente : inutile de la réanalyser.
        // Différence moyenne (0-255) en dessous de laquelle on saute
        // l'inférence, et délai maximal entre deux analyses forcées.
        staticThreshold: 0.9,
        staticMaxSkipMs: 500,

        // Largeur maximale du retour caméra dessiné à l'écran. Au-delà,
        // on dessine plus petit et le CSS étire : invisible sur un décor
        // atténué, mais bien moins de pixels à recopier chaque frame.
        feedbackMaxWidth: 960
    },

    /* --- KINECT ---
       Le capteur fait le suivi du squelette sur son propre matériel, à
       30 Hz, sans rien coûter au processeur de la borne. Sur un mini PC où
       MediaPipe demande un demi-millier de millisecondes par détection,
       ce n'est pas un confort mais la seule voie praticable.

       Il exige un programme local (voir bridge/) : la Kinect v2 parle en
       transferts isochrones USB 3.0, que WebUSB ne sait pas faire. Quand
       le pont ne répond pas, la borne retombe sur la webcam sans rien
       demander à personne. */
    kinect: {
        // 'auto' : on ne cherche le pont que si la page est servie en local.
        // Sur GitHub Pages il ne peut pas exister — le pont n'écoute que
        // localhost, et Chrome interroge désormais l'utilisateur avant
        // qu'un site public l'atteigne. Faire attendre les visiteurs pour
        // un pont impossible n'aurait aucun sens. true force la recherche,
        // false l'interdit.
        enabled: 'auto',

        port: 8181,

        // Inverse horizontalement le squelette reçu. La Kinect projette ses
        // articulations dans son image couleur, non miroitée comme une
        // photo — donc dans le même repère que MediaPipe, et la bascule
        // devrait rester à false. Elle existe parce que cette équivalence
        // se vérifie à l'œil sur la borne, pas par le raisonnement : la
        // touche K la retourne en direct.
        mirror: false,

        // Temps laissé au pont pour se manifester au démarrage. Au-delà,
        // on considère qu'il n'y en a pas et on passe à la webcam : mieux
        // vaut une borne qui démarre qu'une borne qui attend.
        waitMs: 2500
    },

    /* --- ENTRÉES --- */
    input: {
        // Réactivité du pointage. 0 = très lissé (mou), 1 = brut (nerveux).
        // Traduit en réglage du filtre 1 € : le lissage s'adapte à la
        // vitesse, donc plus besoin d'arbitrer entre tremblement et retard.
        smoothing: 0.75,
        menuSmoothing: 0.35,

        filter: {
            // Coupure au repos (Hz) aux deux extrémités de `smoothing`
            minCutoffSlow: 0.6,
            minCutoffFast: 3.2,
            // Réactivité à la vitesse : plus haut = moins de retard
            beta: 0.012,
            derivativeCutoff: 1
        },

        // Pincement pouce/index, exprimé EN PART DE MAIN (distance
        // pouce-index rapportée à la longueur de la paume) : un seuil en
        // pixels dépendait de la distance à la caméra, et une personne un
        // peu éloignée validait en permanence sans rien faire.
        //
        // Index tendu, pouce replié, on tourne autour de 0,7 ; un vrai
        // pincement descend sous 0,3. L'hystérésis empêche l'état de
        // clignoter quand la mesure flotte entre les deux.
        pinchOn: 0.42,
        pinchOff: 0.62,

        // Ouverture de bouche (normalisée) considérée comme "ouverte"
        mouthOpenThreshold: 0.05,

        // Nombre de frames sans détection avant de déclarer le joueur absent.
        // Évite que le curseur disparaisse au moindre raté de l'IA.
        lostFramesTolerance: 6,

        // Compensation de latence (ms). Entre le moment où la caméra capte
        // un geste et celui où l'IA rend son verdict, il s'écoule le temps
        // d'une analyse. On avance la position dans le sens du mouvement
        // pour rattraper ce retard — plafonné, sinon un geste brusque
        // enverrait le curseur au-delà de la main.
        leadMs: 90,

        // Continuité d'identité : une détection est rattachée au joueur dont
        // la dernière position est la plus proche, plutôt qu'à la moitié
        // d'écran qu'elle occupe. Deux joueurs qui se croisent ne
        // s'échangent plus leurs curseurs.
        reassignPenalty: 0.55
    },

    /* --- MOTEUR --- */
    engine: {
        // Temps de survol (ms) pour valider un "clic" sans souris
        dwellTime: 1000,

        // Rayon d'aimantation (px) : un bouton attire le curseur qui passe
        // à côté. Viser au pixel près avec le doigt tendu est épuisant, et
        // les cartes du menu sont séparées par des gouttières où le pointeur
        // tombait sans cesse.
        magnetRadius: 64,

        // Tolérance (ms) avant de perdre une cible : le suivi tremble, et
        // une sortie d'une frame ne doit pas remettre la jauge à zéro.
        dwellGrace: 320,

        // Délai d'armement (ms) après un clic ou un changement d'écran.
        // Sans lui, revenir au menu validait aussitôt la carte qui se
        // trouvait sous le doigt : on quittait un jeu pour en lancer un
        // autre sans l'avoir demandé.
        armDelay: 900,

        // Delta time maximum (s). Sans ça, un retour d'onglet fait exploser
        // la physique de tous les jeux d'un coup.
        maxDelta: 1 / 20
    },

    /* --- CAPTURE (photo + vidéo) --- */
    capture: {
        countdown: 3,            // secondes avant le déclenchement d'une photo
        historySize: 12,         // captures gardées en mémoire pour la session
        photoPixelRatio: 2,      // finesse de la photo exportée
        videoPixelRatio: 1,      // la vidéo privilégie la fluidité
        videoFps: 30,
        videoBitrate: 6_000_000, // ~6 Mb/s : net sans fichier démesuré
        background: '#101214'
    },

    /* --- AUDIO --- */
    audio: {
        musicVolume: 0.5,
        sfxVolume: 1.0,
        fadeTime: 1000
    }
};
