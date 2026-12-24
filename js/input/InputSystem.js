import { HandLandmarker, PoseLandmarker, FaceLandmarker, FilesetResolver } from '../vendor/vision_bundle.js';
import { CONFIG } from '../core/Config.js';
import { FallbackInput } from './FallbackInput.js';
import { KinectInput } from './KinectInput.js';
import { VisionWorkerClient } from './VisionWorkerClient.js';
import { Vec2Filter, OneEuroFilter, Hysteresis } from './filters.js';

/**
 * SYSTÈME D'ENTRÉES
 *
 * Transforme la webcam en manette : mains, corps et visage deviennent
 * deux "joueurs" normalisés que les jeux consomment via `inputs.players`.
 *
 * Deux modes :
 *   - 'vision'  : MediaPipe + webcam (mode normal)
 *   - 'fallback': souris + clavier (si caméra ou modèles indisponibles)
 *
 * Dans les deux cas la forme des données est identique : un jeu n'a pas
 * à savoir d'où viennent les entrées.
 */
export class InputSystem {
    constructor() {
        // 1. Éléments DOM
        this.video = document.getElementById('webcam-video');
        this.feedbackCanvas = document.getElementById('feedback-canvas');
        this.feedbackCtx = this.feedbackCanvas.getContext('2d');

        // 2. Canvas invisible pour l'analyse IA
        this.analysisCanvas = document.createElement('canvas');
        this.analysisCanvas.width = CONFIG.vision.analysisWidth;
        this.analysisCanvas.height = CONFIG.vision.analysisHeight;
        this.analysisCtx = this.analysisCanvas.getContext('2d', { willReadFrequently: true });

        // Réglages ajustables à chaud par le gestionnaire de qualité
        // (js/core/Quality.js). Ils partent de la configuration du projet.
        this._analysis = { width: CONFIG.vision.analysisWidth, height: CONFIG.vision.analysisHeight };
        this._maxFps = CONFIG.vision.maxFps;
        this._feedbackMaxWidth = CONFIG.vision.feedbackMaxWidth;
        this._cameraSize = { ...CONFIG.vision.camera };
        this.drawOverlays = true;
        this.qualityName = 'élevée';

        // 3. État du système
        this.players = [];
        this.isReady = false;
        this.mode = 'fallback';     // 'vision' | 'fallback'
        this.fallbackReason = null; // message affiché à l'écran de boot

        this.enableHands = true;
        this.enableFace = false;
        this.enablePose = false;

        // --- CONFIGURATION & MÉMOIRE ---
        this.smoothing = CONFIG.input.smoothing;
        this.calibration = this.loadCalibration();

        // --- OPTION FANTÔME (touche G) : duplique le joueur 1 pour tester le 2 joueurs
        this.useGhost = false;

        // Curseur / compat historique
        this.hand = null;
        this.mouse = { x: 0, y: 0 };

        // Cadencement de l'IA (le rendu reste à 60 fps)
        this._lastDetectionTime = 0;
        this._lastTimestamp = 0;
        this._lastFrameTime = 0;
        this._results = { hand: null, pose: null, face: null };

        // Incrémenté à chaque nouvelle analyse. Les jeux qui mesurent un
        // MOUVEMENT en ont besoin : l'IA tourne moins vite que l'écran, et
        // en mode souris les tableaux de points sont recyclés — impossible
        // de deviner la fraîcheur des données autrement.
        this.versions = { hand: 0, pose: 0, face: 0 };

        // Auto-régulation : coût moyen d'une analyse, et détection des
        // nouvelles images webcam pour ne jamais analyser deux fois la même.
        this._detectionBudget = 0;
        this._videoFrameSeen = false;
        this._hasFrameCallback = false;
        this._detectorCursor = 0;
        this.skippedFrames = 0;   // analyses évitées sur image identique
        this._videoFrameId = 0;
        this._drawnFrameId = -1;

        // 'worker' : l'inférence tourne dans un Web Worker et ne bloque
        // jamais le rendu. 'main' : chemin synchrone historique (secours).
        this.backend = 'main';
        this.workerClient = null;
        this._lastPumpTime = 0;
        this._grabbingFrame = false;
        this.lastInferenceMs = 0;
        this.trackedPlayers = CONFIG.vision.defaultPlayers;

        // --- DIAGNOSTIC (panneau de la touche D) ---
        //
        // Le coût global ne suffit pas à comprendre un ralentissement :
        // les trois détecteurs s'alternent et n'ont pas du tout le même
        // prix — le maillage facial coûte plusieurs fois une main. Une
        // moyenne unique les confond, et c'est ce qui nous a fait chercher
        // au mauvais endroit.
        this.diagnostics = {
            delegateAsked: null,   // ce que la configuration a décidé
            delegateMeasured: null,  // ce que la mesure a tranché, si elle a eu lieu
            renderer: null,        // carte graphique vue par WebGL
            models: {},            // kind → { delegate, source, tries, loadMs }
            cost: { hand: 0, pose: 0, face: 0 },     // ms, moyenne glissante
            samples: { hand: 0, pose: 0, face: 0 },
            analysesPerSec: 0,
            cameraActual: null,    // ce que la webcam a réellement accordé
            warnings: []
        };

        // Délégué imposé depuis le panneau de diagnostic. null = on laisse
        // `resolveDelegate()` décider. Sert au banc d'essai, qui compare
        // GPU et processeur sur la machine réelle plutôt que de déduire le
        // bon choix du nom de la carte graphique — déduction qui s'est
        // révélée fausse sur un GPU faible mais bien réel.
        this._delegateOverride = null;
        this._activeSource = null;

        /** Pont Kinect, créé seulement s'il répond au démarrage. */
        this.kinect = null;
        this._kinectLost = false;
        this._analysisCount = 0;
        this._analysisWindowStart = 0;

        // Tampons réutilisés : le miroir des landmarks de pose était
        // recréé à chaque frame (33 objets × 2 joueurs × 60 fps).
        this._mirrorBuffers = [[], []];

        // Un filtre 1 € par joueur : stable à l'arrêt, sans retard en
        // mouvement. Il fournit aussi la vitesse, que plusieurs jeux
        // recalculaient chacun dans leur coin.
        this._filters = [this._makeFilter(), this._makeFilter()];
        this._zFilters = [new OneEuroFilter({ minCutoff: 0.8, beta: 0.01 }), new OneEuroFilter({ minCutoff: 0.8, beta: 0.01 })];
        this._pinch = [
            new Hysteresis(CONFIG.input.pinchOn, CONFIG.input.pinchOff),
            new Hysteresis(CONFIG.input.pinchOn, CONFIG.input.pinchOff)
        ];

        // Dernière position connue de chaque joueur, par type de détection.
        // C'est elle qui garantit la continuité d'identité.
        this._anchors = {
            pose: [emptyAnchor(), emptyAnchor()],
            hand: [emptyAnchor(), emptyAnchor()],
            face: [emptyAnchor(), emptyAnchor()]
        };

        // Mémoire de détection : évite le clignotement quand l'IA rate une frame
        this._lostFrames = [0, 0];
        this._lastGoodPlayers = [null, null];

        this.fallback = new FallbackInput();

        window.addEventListener('mousemove', (e) => {
            this.mouse.x = e.clientX;
            this.mouse.y = e.clientY;
        });

        window.addEventListener('keydown', (e) => {
            if (e.repeat) return;
            const key = e.key.toLowerCase();
            if (key === 'v') this.toggleView();
            if (key === 'g') {
                this.useGhost = !this.useGhost;
                console.log(`👻 MODE FANTÔME: ${this.useGhost ? 'ACTIVÉ' : 'DÉSACTIVÉ'}`);
            }
        });

        this.feedbackCanvas.classList.add('view-vignette');
    }

    // ==========================================================
    //  A. RÉGLAGES & PERSISTANCE
    // ==========================================================

    setSmoothing(val) {
        this.smoothing = Math.max(0.01, Math.min(1.0, val));

        // `smoothing` reste l'API des jeux ; on la traduit en fréquence de
        // coupure au repos. Plus le jeu veut du nerf, plus on coupe haut.
        const { minCutoffSlow, minCutoffFast } = CONFIG.input.filter;
        const cutoff = minCutoffSlow + (minCutoffFast - minCutoffSlow) * this.smoothing;

        for (const filter of this._filters) {
            filter.x.minCutoff = cutoff;
            filter.y.minCutoff = cutoff;
        }
    }

    _makeFilter() {
        const { beta, derivativeCutoff, minCutoffSlow, minCutoffFast } = CONFIG.input.filter;
        return new Vec2Filter({
            minCutoff: minCutoffSlow + (minCutoffFast - minCutoffSlow) * CONFIG.input.smoothing,
            beta,
            derivativeCutoff
        });
    }

    saveCalibration(data) {
        this.calibration = { ...this.calibration, ...data };
        try {
            localStorage.setItem('arcade_calibration', JSON.stringify(this.calibration));
        } catch (e) {
            console.warn('⚠️ Calibration non sauvegardée (stockage indisponible).', e);
        }
    }

    loadCalibration() {
        const defaults = {
            scaleX: 30, scaleY: 20, scaleZ: 40,
            offsetX: 0, offsetY: 0, offsetZ: 0,
            refSize: 0
        };
        try {
            const data = localStorage.getItem('arcade_calibration');
            return data ? { ...defaults, ...JSON.parse(data) } : defaults;
        } catch (e) {
            // localStorage corrompu ou navigation privée : on repart des valeurs par défaut
            console.warn('⚠️ Calibration illisible, valeurs par défaut utilisées.', e);
            return defaults;
        }
    }

    /**
     * Applique le filtre 1 € à la position principale d'un joueur et en
     * déduit sa vitesse.
     */
    _place(target, x, y, dt) {
        const filter = this._filters[target.id];
        const point = filter.filter(x, y, dt);

        target.velocity.x = filter.x.speed;
        target.velocity.y = filter.y.speed;
        target.velocity.speed = filter.speed;

        // Compensation de latence : la position affichée est celle d'une
        // analyse déjà ancienne. On la projette en avant selon la vitesse
        // mesurée, du temps qu'aura duré cette analyse. Le geste redevient
        // synchrone du curseur, y compris sur une machine lente — là où le
        // retard était le plus pénible.
        const lead = this._lead();
        target.x = point.x + filter.x.speed * lead;
        target.y = point.y + filter.y.speed * lead;
    }

    /** Anticipation, en secondes : le coût d'une analyse, plafonné. */
    _lead() {
        if (this.mode !== 'vision') return 0;
        const cap = CONFIG.input.leadMs / 1000;
        return Math.min(cap, this.lastInferenceMs / 1000);
    }

    /** Profondeur estimée à partir de la taille apparente de la main. */
    getCalibratedZ(currentSize) {
        if (this.calibration.refSize > 0) {
            return (currentSize / this.calibration.refSize - 1) * this.calibration.scaleZ;
        }
        return 0;
    }

    // ==========================================================
    //  B. AFFICHAGE DU RETOUR CAMÉRA
    // ==========================================================

    /**
     * Retire ou rend le calque du retour caméra, touche « O ».
     *
     * Non pas un confort d'affichage mais une MESURE : c'est la seule façon
     * de departager le dessin dans ce canevas, que le réglage automatique a
     * déjà innocenté, et la composition du calque lui-même, qu'il n'a pas
     * touchée. Une surface étirée sur tout l'écran coûte au compositeur
     * autant quelle que soit la définition de sa source.
     */
    toggleFond() {
        this.fondEteint = !this.fondEteint;
        this.feedbackCanvas.style.visibility = this.fondEteint ? 'hidden' : '';
        // Le canevas garde sa place dans la mise en page ; seul le
        // compositeur cesse de le peindre. Et plus rien n'y est dessiné.
        return this.fondEteint;
    }

    toggleView() {
        const cl = this.feedbackCanvas.classList;
        if (cl.contains('view-vignette')) cl.replace('view-vignette', 'view-fullscreen');
        else cl.replace('view-fullscreen', 'view-vignette');
        this.resizeFeedbackCanvas();
    }

    /**
     * Applique un palier de qualité (voir js/core/Quality.js).
     *
     * Tout est réglable à chaud : rien n'est recréé, ni la caméra, ni les
     * modèles. Un changement de palier en pleine partie ne se voit donc
     * pas autrement que par un décor un peu plus grossier.
     */
    /**
     * Impose une définition d'analyse, hors des paliers de qualité.
     *
     * Sert au banc d'essai : mesurer l'effet de la définition demande de la
     * changer sans toucher au reste du palier. Le palier suivant la reprend
     * en main.
     */
    setAnalysisSize(width, height) {
        if (width === this._analysis.width && height === this._analysis.height) return;

        this._analysis = { width, height };
        this.analysisCanvas.width = width;
        this.analysisCanvas.height = height;
        this.workerClient?.resize(width, height);
    }

    applyQuality(level) {
        this.qualityName = level.name;
        this._maxFps = level.maxFps;
        this._feedbackMaxWidth = level.feedbackMaxWidth;
        this.drawOverlays = level.overlays;

        if (level.analysis.width !== this._analysis.width || level.analysis.height !== this._analysis.height) {
            this._analysis = { ...level.analysis };
            this.analysisCanvas.width = this._analysis.width;
            this.analysisCanvas.height = this._analysis.height;
            this.workerClient?.resize(this._analysis.width, this._analysis.height);
        }

        this._applyCameraSize(level.camera);
        this.resizeFeedbackCanvas();
    }

    /**
     * Demande une autre définition à la webcam, sans couper le flux.
     * Moins de pixels à décoder puis à réduire : sur une machine modeste,
     * c'est souvent le poste le plus lourd de toute la chaîne.
     */
    _applyCameraSize(size) {
        if (!size || (size.width === this._cameraSize.width && size.height === this._cameraSize.height)) return;
        this._cameraSize = { ...size };

        const track = this.stream?.getVideoTracks?.()[0];
        if (!track?.applyConstraints) return;

        track.applyConstraints({ width: { ideal: size.width }, height: { ideal: size.height } })
            .catch((error) => console.warn('⚠️ Définition caméra refusée :', error?.message || error));
    }

    resizeFeedbackCanvas() {
        const { clientWidth, clientHeight } = this.feedbackCanvas;
        if (!clientWidth || !clientHeight) return;

        // Le retour caméra est un décor atténué : le dessiner en pleine
        // résolution écran coûte cher pour rien. On plafonne sa largeur et
        // on laisse le CSS l'étirer.
        const scale = Math.min(1, this._feedbackMaxWidth / clientWidth);
        const width = Math.round(clientWidth * scale);
        const height = Math.round(clientHeight * scale);

        if (this.feedbackCanvas.width !== width || this.feedbackCanvas.height !== height) {
            this.feedbackCanvas.width = width;
            this.feedbackCanvas.height = height;
        }
    }

    setCameraMode(mode) {
        this.feedbackCanvas.classList.remove('view-vignette', 'view-fullscreen');

        // Sans caméra, afficher un rectangle noir n'apporte rien. Mais la
        // Kinect, elle, EN A UNE : son flux couleur alimente le retour depuis
        // qu'il est branché. Cette condition le masquait dans tous les modes
        // sauf « vision », et un joueur devant la borne ne voyait donc pas où
        // il se tenait — « on ne voit rien sinon de où on est ».
        const aUneSource = this.mode === 'vision'
            || (this.mode === 'kinect' && CONFIG.kinect?.feedback !== false);

        if (!aUneSource || mode === 'hidden') {
            this.feedbackCanvas.style.display = 'none';
            return;
        }

        this.feedbackCanvas.style.display = 'block';
        this.feedbackCanvas.classList.add(mode === 'fullscreen' ? 'view-fullscreen' : 'view-vignette');
        this.resizeFeedbackCanvas();
    }

    /**
     * Combien de personnes l'IA doit-elle suivre ?
     *
     * Suivre deux mains, c'est faire tourner le modèle deux fois. Un jeu
     * solo n'en a pas besoin : on le dit aux détecteurs, ce qui divise
     * presque par deux le coût de l'analyse.
     */
    setPlayerCount(count) {
        const wanted = count >= 2 ? 2 : 1;
        if (wanted === this.trackedPlayers) return;
        this.trackedPlayers = wanted;

        if (this.mode !== 'vision') return;

        if (this.backend === 'worker') {
            this.workerClient.setPlayers(wanted);
        } else {
            // setOptions est asynchrone : on ignore les erreurs éventuelles,
            // le détecteur continue simplement avec son réglage précédent.
            this.handLandmarker?.setOptions({ numHands: wanted }).catch(noop);
            this.poseLandmarker?.setOptions({ numPoses: wanted }).catch(noop);
            this.faceLandmarker?.setOptions({ numFaces: wanted }).catch(noop);
        }

        console.log(`⚙️ INPUTS: suivi de ${wanted} joueur(s)`);
    }

    /**
     * Active uniquement les IA nécessaires au jeu courant.
     * Chaque détecteur désactivé, c'est ~30 % de CPU en moins.
     */
    /** Avis de changement de source, à afficher une fois puis à oublier. */
    prendreAvisSource() {
        const avis = this._avisSource;
        this._avisSource = null;
        return avis;
    }

    setActiveTrackers(config = {}) {
        const changed = this.enableHands !== (config.hands !== false)
            || this.enableFace !== (config.face === true)
            || this.enablePose !== (config.pose === true);

        this.enableHands = config.hands !== false; // activé par défaut (curseur)
        this.enableFace = config.face === true;
        this.enablePose = config.pose === true;

        // Les détecteurs changent : l'historique d'identité ne vaut plus rien
        if (changed) {
            this._forgetAnchors('pose');
            this._forgetAnchors('hand');
            this._forgetAnchors('face');
        }

        this.workerClient?.setConfig({
            hands: this.enableHands,
            pose: this.enablePose,
            face: this.enableFace
        });

        // Chemin synchrone : les modèles sont chargés à la demande, donc
        // un jeu qui réclame le visage pour la première fois déclenche son
        // téléchargement ici. Le suivi démarre dès qu'il est prêt.
        if (this.backend === 'main') {
            this._ensureLandmarkers().catch((error) => {
                console.warn('⚠️ Modèle indisponible :', error?.message || error);
            });
        }

        console.log(`⚙️ INPUTS: mains=${this.enableHands} pose=${this.enablePose} visage=${this.enableFace}`);
    }

    /**
     * Rejoue l'initialisation du worker avec un autre délégué.
     *
     * Le délégué est figé à la création des modèles : en changer impose de
     * tout recharger. C'est long — plusieurs centaines de millisecondes par
     * modèle — donc réservé au diagnostic, jamais au fil d'un jeu.
     *
     * @param {'GPU'|'CPU'|null} delegate - null rend la main à la détection
     * @returns {Promise<boolean>} true si le worker a redémarré
     */
    async setDelegate(delegate) {
        if (this.backend !== 'worker' || !this._activeSource) return false;

        const previous = this._delegateOverride;
        this._delegateOverride = delegate;

        this.workerClient?.dispose();
        this.workerClient = null;
        this.diagnostics.models = {};
        this.resetMeasures();

        try {
            await this._initWorker(this._activeSource);
            return true;
        } catch (error) {
            // Le délégué demandé n'a pas pris : on remonte à l'état
            // précédent plutôt que de laisser la borne sans vision.
            console.warn('⚠️ Changement de délégué impossible :', error?.message || error);
            this._delegateOverride = previous;
            try {
                await this._initWorker(this._activeSource);
            } catch (fatal) {
                this.diagnostics.warnings.push('worker perdu après changement de délégué');
            }
            return false;
        }
    }

    /**
     * Mesure quel délégué est le plus rapide, et s'en souvient.
     *
     * « auto » reposait sur une règle : garder le GPU sauf si WebGL est
     * émulé. Sur la borne, cette règle se trompe du tout au tout — le GPU y
     * est deux à six fois PLUS LENT que le processeur sur les trois modèles,
     * un circuit intégré passant plus de temps à transférer l'image et à
     * relire le résultat qu'à calculer. Aucune règle écrite d'avance ne peut
     * prévoir cela : seule la mesure le peut.
     *
     * Le résultat est gardé par machine, repéré par sa carte graphique : une
     * mise à jour de pilote ou un autre poste refait la mesure, le même
     * poste ne la refait jamais.
     *
     * @returns {Promise<{delegate: string, gpu: number|null, cpu: number|null}|null>}
     */
    async calibrateDelegate({ samples = 6, onStatus = null } = {}) {
        if (this.backend !== 'worker' || this.mode !== 'vision') return null;

        const before = this._delegateOverride;
        const temps = {};

        // Chaque changement de délégué reconstruit le worker et recharge TOUS
        // les modèles actifs. Mesurer avec les trois en ligne, c'est six
        // chargements au lieu de deux — plusieurs minutes sur une machine
        // lente, pendant lesquelles la borne semble figée. L'étalonnage ne
        // chronomètre que les mains : il n'a besoin que d'elles.
        const detecteurs = {
            hands: this.enableHands, face: this.enableFace, pose: this.enablePose
        };
        const allege = detecteurs.face || detecteurs.pose;
        if (allege) this.setActiveTrackers({ hands: true, face: false, pose: false });

        try {
            for (const delegate of ['GPU', 'CPU']) {
                onStatus?.(`ÉTALONNAGE ${delegate}...`);
                if (!await this.setDelegate(delegate)) { temps[delegate] = null; continue; }

                // Les premières images paient le réveil des modèles, et bien
                // plus longtemps que prévu : sur la borne, l'étalonnage
                // relevait 168 ms et 400 ms là où le régime établi tient en
                // 9 ms. Attendre neuf cents millisecondes ne suffit pas —
                // c'est un nombre d'images qu'il faut laisser passer, car
                // une machine lente en produit d'autant moins.
                await wait(900);
                this.resetMeasures();
                await this._awaitCost('hand', WARMUP_SAMPLES);   // jetées
                this.resetMeasures();
                temps[delegate] = await this._awaitCost('hand', samples);
            }
        } catch (error) {
            console.warn('⚠️ Étalonnage interrompu :', error?.message || error);
        }

        const gpu = temps.GPU ?? null;
        const cpu = temps.CPU ?? null;

        // Sans mesure exploitable des deux côtés, on garde l'état d'avant
        // plutôt que de trancher sur un seul chiffre.
        let choisi = null;
        if (gpu !== null && cpu !== null) choisi = cpu < gpu ? 'CPU' : 'GPU';
        else if (gpu !== null) choisi = 'GPU';
        else if (cpu !== null) choisi = 'CPU';

        await this.setDelegate(choisi ?? before);
        if (allege) this.setActiveTrackers(detecteurs);
        if (choisi) this._rememberDelegate(choisi, { gpu, cpu });

        return choisi ? { delegate: choisi, gpu, cpu } : null;
    }

    /** Coût moyen d'un modèle sur N mesures, ou null si rien n'arrive. */
    async _awaitCost(kind, samples) {
        const deadline = performance.now() + CALIBRATION_TIMEOUT;

        // `diagnostics.cost` est une MOYENNE GLISSANTE du coût d'une
        // inférence, pas un cumul : la diviser par le nombre de mesures
        // donnait un chiffre qui rétrécit à mesure qu'on mesure, et sans
        // rapport avec la durée réelle d'une inférence.
        while (performance.now() < deadline) {
            if (this.diagnostics.samples[kind] >= samples) return this.diagnostics.cost[kind];
            await wait(120);
        }
        return this.diagnostics.samples[kind] ? this.diagnostics.cost[kind] : null;
    }

    /** Clé de mémorisation : la carte graphique, pas l'utilisateur. */
    _delegateKey() {
        const renderer = this.diagnostics.renderer || 'inconnu';
        return `jarvis.delegate.${renderer.replace(/\s+/g, '_').slice(0, 80)}`;
    }

    _rememberDelegate(delegate, mesures) {
        try {
            localStorage.setItem(this._delegateKey(), JSON.stringify({
                delegate, ...mesures, le: new Date().toISOString().slice(0, 10)
            }));
        } catch { /* navigation privée : on se contente de la session */ }
    }

    /** Délégué retenu lors d'un étalonnage précédent, ou null. */
    rememberedDelegate() {
        try {
            const brut = localStorage.getItem(this._delegateKey());
            return brut ? JSON.parse(brut) : null;
        } catch { return null; }
    }

    /** Oublie la mesure : le prochain démarrage réétalonne. */
    forgetDelegate() {
        try { localStorage.removeItem(this._delegateKey()); } catch { /* ignoré */ }
    }

    /**
     * Retourne le squelette Kinect horizontalement (touche K).
     * @returns {boolean|null} le nouvel état, ou null sans Kinect
     */
    toggleKinectMirror() {
        if (!this.kinect) {
            console.log('🦴 Aucun pont Kinect : rien à inverser.');
            return null;
        }

        this.kinect.mirror = !this.kinect.mirror;

        // Les filtres de lissage tiennent une position qui vient de sauter à
        // l'autre bout de l'écran : les laisser rattraper produirait un
        // glissement de plusieurs dixièmes de seconde.
        this._forgetPlayer(0);
        this._forgetPlayer(1);

        console.log(`🦴 Miroir Kinect : ${this.kinect.mirror ? 'ACTIVÉ' : 'désactivé'}`);
        return this.kinect.mirror;
    }

    /** Repart de zéro sur les moyennes : une mesure ne doit pas traîner l'ancienne. */
    resetMeasures() {
        const diag = this.diagnostics;
        for (const kind of ['hand', 'pose', 'face']) {
            diag.cost[kind] = 0;
            diag.samples[kind] = 0;
        }
        diag.analysesPerSec = 0;
        this.skippedFrames = 0;
        this._analysisCount = 0;
        this._analysisWindowStart = 0;
    }

    // ==========================================================
    //  C. BOUCLE PRINCIPALE
    // ==========================================================

    update(timestamp, display) {
        // dt réel entre deux frames, borné (retour d'onglet, lag...)
        const dt = this._lastFrameTime
            ? Math.min((timestamp - this._lastFrameTime) / 1000, CONFIG.engine.maxDelta)
            : 1 / 60;
        this._lastFrameTime = timestamp;

        const p1 = this._createEmptyPlayer(0, 0.25, display);
        const p2 = this._createEmptyPlayer(1, 0.75, display);

        if (this.mode === 'kinect' && this.isReady) {
            this._updateFromKinect(display, dt, p1, p2);
        } else if (this.mode === 'vision' && this.isReady) {
            this._updateFromVision(timestamp, display, dt, p1, p2);
        } else {
            this._updateFromFallback(display, dt, p1, p2);
        }

        this._applyGhost(display, p1, p2);
        this._applyDetectionMemory([p1, p2]);

        this.players = [p1, p2];
        this.hand = p1;

        if (display.updateCursor) display.updateCursor(p1);
    }

    _createEmptyPlayer(id, defaultX, display) {
        const x = defaultX * display.virtW;
        const y = 0.5 * display.virtH;
        return {
            id,
            detected: false,
            x, y, z: 0,
            type: 'none',
            isClicking: false,

            // Vitesse lissée du point principal, en pixels par seconde.
            // Plusieurs jeux la recalculaient à la main, mal.
            velocity: { x: 0, y: 0, speed: 0 },

            // Compat historique
            indexTip: { x, y },
            handCenter: { x, y },
            raw: { size: 0 },

            hand: null,
            face: null,
            pose: null,
            poseLandmarks: null
        };
    }

    // ---------- MODE SOURIS / CLAVIER ----------

    _updateFromFallback(display, dt, p1, p2) {
        this._applyDetections(this.fallback.sample(dt), 'virtual', display, dt, p1, p2);
    }

    // ---------- MODE KINECT ----------

    /**
     * Le squelette du pont emprunte exactement le chemin du clavier.
     *
     * C'est délibéré : la Kinect hérite ainsi du lissage, de l'hystérésis
     * du pincement, de l'identité des joueurs et du miroir, au lieu d'en
     * redéfinir une version à elle. Un troisième chemin d'inférence est
     * précisément ce qu'il ne faut pas ajouter à ce projet.
     */
    _updateFromKinect(display, dt, p1, p2) {
        // LE DÉCOR, SANS JAMAIS D'ANALYSE : c'est l'inférence qui coûtait
        // cher, pas l'affichage.
        //
        // La condition exigeait une webcam prête. Or la borne n'en ouvre pas
        // forcément une en mode Kinect : le retour restait alors noir et le
        // joueur ne voyait pas où il se tenait. L'image du capteur suffit
        // désormais, et passe avant la webcam quand les deux sont là —
        // c'est le capteur qui fournit le squelette.
        const aUneImage = Boolean(this.kinect?.colorImage)
            || (this.video && this.video.readyState >= 2);
        if (aUneImage && this.feedbackCanvas.style.display !== 'none') {
            this._drawCameraFeedback();
        }

        // UNE IMAGE IGNOREE NE SUFFIT PAS A CONDAMNER LE PONT.
        //
        // « L'image s'est freeze puis j'ai eu le message pont absent. » Le gel
        // precede l'accusation et il en est la cause : pendant un blocage du
        // fil principal aucun message n'est traite, l'horodatage vieillit, et
        // la reprise lit un pont « absent » alors qu'il n'a jamais cesse
        // d'emettre. Le moteur rend bien ce temps au pont, mais l'ordre des
        // deux lectures dans l'image de reprise n'est pas garanti.
        //
        // Exiger trois images de suite coupe court a toute question d'ordre :
        // l'image de reprise ne compte que pour une, et la suivante, normale,
        // remet le compteur a zero. Devant une panne reelle, trois images
        // passent en une fraction de seconde.
        if (!this.kinect?.available) {
            this._sansPont = (this._sansPont || 0) + 1;
        } else {
            this._sansPont = 0;
        }

        if (this._sansPont >= 3) {
            // Le pont a lâché en cours de route : la souris prend le relais
            // plutôt que de laisser la borne figée sur un dernier squelette.
            if (!this._kinectLost) {
                this._kinectLost = true;
                this.fallback.enable();
                console.warn('⚠️ Pont Kinect muet, bascule sur souris/clavier.');

                // LA BASCULE DOIT SE VOIR À L'ÉCRAN.
                //
                // Elle n'allait qu'à la console, que personne ne regarde en
                // jouant. Or le repli synthétise son propre squelette, posé
                // sous la souris : souris immobile, squelette immobile — et
                // l'image couleur continue d'arriver par sa socket. Vu de la
                // borne, cela ne ressemble pas à un changement de source mais
                // à un plantage, et c'est ainsi que ça a été rapporté.
                this._avisSource = 'Pont Kinect muet — souris et clavier prennent le relais';
            }
            this._updateFromFallback(display, dt, p1, p2);
            return;
        }

        if (this._kinectLost) {
            this._kinectLost = false;
            console.log('🦴 Pont Kinect de retour.');
            this._avisSource = 'Pont Kinect de retour';
        }

        // Le pas de temps nourrit le lissage adaptatif du visage.
        const detections = this.kinect.sample(dt);

        // Tracé par-dessus l'image caméra : c'est la seule façon de vérifier
        // l'orientation. Si le squelette se superpose au corps, le repère
        // est bon ; s'il part à l'opposé, il est inversé. Aucun raisonnement
        // sur les conventions de repère ne remplace ce coup d'œil.
        if (this.drawOverlays && this.feedbackCanvas.style.display !== 'none') {
            for (const det of detections) {
                if (det.active && det.pose) this.drawKinectPose(det.pose, display);
            }
        }

        this._applyDetections(detections, 'kinect', display, dt, p1, p2);
    }

    /**
     * Traitement commun à toute source qui livre des landmarks tout faits,
     * par opposition à MediaPipe qui les produit image par image.
     *
     * @param {Array<object>} detections - une entrée par place de joueur
     * @param {string} type - ce qu'on inscrit dans `player.type`
     */
    _applyDetections(detections, type, display, dt, p1, p2) {
        const targets = [p1, p2];

        // COUPER UNE FAMILLE N'A DE SENS QUE POUR MEDIAPIPE.
        //
        // Ces drapeaux existent pour épargner une INFÉRENCE : sous MediaPipe,
        // un modèle de moins rend son rythme aux autres, et c'est le levier
        // le plus direct contre la lenteur. Mais la Kinect, elle, calcule
        // tout dans le pont quoi qu'on demande : couper une famille
        // n'économise rien du tout et ne fait que cacher des données déjà
        // produites.
        //
        // Le laboratoire l'a montré sans ambiguïté. Après un passage en
        // webcam où les calques avaient été essayés un à un, le retour en
        // Kinect gardait le dernier réglage — « modèles actifs : pose » — et
        // le rapport annonçait « main : 0 / 21 » et « visage : 0 / 468 »
        // alors que le capteur envoyait les deux, avec « visage suivi : oui »
        // deux lignes plus bas. Un réglage de performance devenu une panne
        // apparente.
        const toutFournir = type === 'kinect';
        const veutMains = toutFournir || this.enableHands;
        const veutPose = toutFournir || this.enablePose;
        const veutVisage = toutFournir || this.enableFace;

        // Ces sources produisent des données neuves à chaque frame
        if (veutMains) this.versions.hand++;
        if (veutPose) this.versions.pose++;
        if (veutVisage) this.versions.face++;

        detections.forEach((det, i) => {
            if (!det.active) return;
            const target = targets[i];
            const pos = display.toVirtual(det.screenX, det.screenY);

            target.detected = true;
            target.type = type;
            this._place(target, pos.x, pos.y, dt);
            target.isClicking = det.pinch;

            // Faux quand la source a perdu la main et fige le pointeur sur
            // sa dernière position connue. Les jeux n'en ont pas besoin — un
            // curseur immobile se comporte comme un curseur — mais le
            // diagnostic doit pouvoir distinguer « immobile » de « suivi ».
            if (det.pointageFrais !== undefined) target.pointageFrais = det.pointageFrais;

            // Les deux mains du capteur, pour le diagnostic : le jeu n'en
            // pilote qu'une, mais on doit pouvoir verifier que l'autre est vue.
            if (det.mains) target.mains = det.mains;

            if (veutPose && det.pose) {
                target.pose = { raw: det.pose };
                target.poseLandmarks = this._mirror(target.id, det.pose);
            }

            // Une source peut n'avoir aucun visage à offrir — c'est le cas
            // de la trame « corps » de la Kinect. Poser un objet vide ferait
            // croire aux jeux qu'un visage est suivi.
            if (veutVisage && det.face) {
                target.face = { raw: det.face, mouthOpen: det.mouthOpen, nose: { x: target.x, y: target.y } };
            }

            if (veutMains && det.hand) {
                target.hand = { raw: det.hand, x: pos.x, y: pos.y };
                target.indexTip = { x: target.x, y: target.y };

                // La Kinect connaît la paume ; le clavier ne peut que la
                // deviner sous le pointeur.
                target.handCenter = det.palmScreenX !== undefined
                    ? display.toVirtual(det.palmScreenX, det.palmScreenY)
                    : { x: target.x, y: target.y + display.virtH * 0.07 };

                target.raw = { size: display.virtH * 0.1 };
            }
        });
    }

    // ---------- MODE VISION ----------

    _updateFromVision(timestamp, display, dt, p1, p2) {
        const feedbackVisible = this.feedbackCanvas.style.display !== 'none';

        // Inutile de recopier la webcam tant qu'elle n'a pas produit une
        // nouvelle image : à 30 fps caméra pour 60 fps d'écran, c'était une
        // recopie plein écran sur deux jetée à la poubelle.
        const freshFrame = !this._hasFrameCallback || this._videoFrameId !== this._drawnFrameId;
        const repaint = feedbackVisible && freshFrame;

        if (repaint) {
            this._drawnFrameId = this._videoFrameId;
            this._drawCameraFeedback();
        }

        // Les squelettes tracés sur le retour vidéo sont un confort, pas une
        // information de jeu : ils sautent en premier quand la machine peine.
        const draw = repaint && this.drawOverlays;

        this._runDetectors(timestamp);

        // `draw` seulement quand l'image vient d'être repeinte : sinon on
        // empilait les mêmes tracés par-dessus eux-mêmes, frame après frame.
        if (this.enablePose) this._applyPose(display, dt, p1, p2, draw);
        if (this.enableHands) this._applyHands(display, dt, p1, p2, draw);
        if (this.enableFace) this._applyFace(display, dt, p1, p2, draw);
    }

    _drawCameraFeedback() {
        if (this.fondEteint) return;
        this.resizeFeedbackCanvas();
        const ctx = this.feedbackCtx;
        const w = this.feedbackCanvas.width;
        const h = this.feedbackCanvas.height;

        // EN MODE KINECT, L'IMAGE VIENT DU CAPTEUR.
        //
        // La webcam est éteinte dans ce mode : le retour restait noir et le
        // joueur ne voyait pas où il se tenait. L'image couleur du capteur
        // prend sa place, avec le MÊME miroir — c'est lui qui accorde le
        // retour au curseur, lequel est calculé en repère écran.
        // EN MODE KINECT, JAMAIS LA WEBCAM EN REPLI.
        //
        // Les deux caméras ne visent ni au même endroit ni avec le même
        // champ : un squelette Kinect posé sur l'image d'une webcam donne le
        // « squelette hyper décalé » qu'on a mis une soirée à élucider. Le
        // laboratoire s'en garde explicitement ; la borne l'autorisait encore.
        const sousKinect = this.mode === 'kinect';
        const source = sousKinect
            ? (this.kinect?.colorImage || null)
            : (this.video?.readyState >= 2 ? this.video : null);

        // LE MIROIR NE S'APPLIQUE PAS AUX DEUX SOURCES.
        //
        // Un flux webcam est retourné pour que le joueur s'y reconnaisse.
        // L'image couleur du capteur, elle, s'accorde déjà au curseur tel
        // que la borne le calcule : la retourner l'en écartait.
        //
        // Mesuré, mire du faux pont dont une tache suit la main : le curseur
        // tombait à 265 px de cette tache avec le miroir, à 34 px sans, sur
        // un canevas de 960 px de large. Ce n'est pas un réglage d'allure,
        // c'est la différence entre viser juste et viser à côté.
        // Le miroir SUIT CELUI DE LA SOURCE, il n'est pas figé. La touche K
        // bascule `kinect.mirror`, ce qui retourne le curseur et le squelette
        // — calculés en `1 - _nx(point)` : sans en tenir compte, l'image
        // restait seule à l'endroit et tout visait à l'opposé.
        const retourner = !sousKinect || this.kinect?.mirror === false;

        // ON NE REDESSINE QUE S'IL Y A UNE IMAGE NEUVE.
        //
        // « Ce qui fait ramer, c'est aussi l'image de fond, mais fort
        // visiblement. » Le pont couleur envoie NEUF images par seconde —
        // relevé sur la borne — et cette fonction tournait a chaque image de
        // jeu, cinquante ou soixante fois par seconde : la même image était
        // étirée en plein écran cinq fois de suite pour rien. Sur un iGPU qui
        // partage un canal mémoire unique avec le processeur, un `drawImage`
        // plein écran est précisément ce qui coûte cher.
        //
        // Le canevas garde son contenu entre deux images : ne rien faire le
        // laisse tel quel, a l'identique. On ne compare donc pas les pixels
        // mais ce qui les détermine — le numéro de l'image du capteur ou
        // l'horodatage de la vidéo, la taille du canevas, et l'état fantôme,
        // qui écrit par-dessus.
        const empreinte = sousKinect
            ? (this.kinect?.colorFrames ?? -1)
            : (this.video?.currentTime ?? -1);
        const signature = `${empreinte}|${w}x${h}|${retourner}|${Boolean(this.useGhost)}`
            + `|${source ? 1 : 0}`;
        if (signature === this._signatureFond) return;
        this._signatureFond = signature;

        ctx.save();
        if (retourner) { ctx.translate(w, 0); ctx.scale(-1, 1); }
        if (source) ctx.drawImage(source, 0, 0, w, h);
        ctx.restore();

        if (!source) {
            ctx.fillStyle = '#05080f';
            ctx.fillRect(0, 0, w, h);
        }

        if (this.useGhost) {
            ctx.fillStyle = 'rgba(255, 0, 0, 0.6)';
            ctx.font = '20px Orbitron, sans-serif';
            ctx.fillText('👻 GHOST ON', 10, 30);
        }
    }

    /**
     * Lance UN détecteur par cycle.
     *
     * `detectForVideo` est synchrone : tant qu'il calcule, la page est
     * figée. Trois garde-fous, dans cet ordre :
     *   1. jamais deux fois la même image webcam (`_videoFrameSeen`) ;
     *   2. plafond `CONFIG.vision.maxFps` ;
     *   3. plafond de charge : si une analyse coûte cher, on l'espace pour
     *      qu'elle ne mange qu'une fraction du temps (`maxLoadRatio`).
     *
     * Quand plusieurs détecteurs sont actifs, ils s'alternent : chacun est
     * un peu moins souvent à jour, mais aucune frame ne cumule leurs coûts.
     */
    _runDetectors(timestamp) {
        if (this.video.readyState < 2) return;
        if (this._hasFrameCallback && !this._videoFrameSeen) return;

        const active = this.backend === 'worker'
            ? this._activeDetectors()
            : this._activeDetectors().filter((kind) => this[`${kind}Landmarker`]);
        if (active.length === 0) return;

        if (this.backend === 'worker') {
            this._pumpWorker(timestamp);
            return;
        }

        const minInterval = Math.max(1000 / this._maxFps, this._detectionBudget);
        if (timestamp - this._lastDetectionTime < minInterval) return;

        this._lastDetectionTime = timestamp;
        this._videoFrameSeen = false;

        // MediaPipe exige des timestamps strictement croissants
        const ts = Math.max(Math.round(timestamp), this._lastTimestamp + 1);
        this._lastTimestamp = ts;

        const started = performance.now();

        this.analysisCtx.drawImage(
            this.video, 0, 0,
            this.analysisCanvas.width, this.analysisCanvas.height
        );

        const toRun = CONFIG.vision.roundRobin ? [this._nextDetector(active)] : active;

        for (const kind of toRun) {
            try {
                const detectorStart = performance.now();
                this._results[kind] = this[`${kind}Landmarker`].detectForVideo(this.analysisCanvas, ts);
                this.versions[kind]++;
                this._recordDetector(kind, performance.now() - detectorStart);
            } catch (error) {
                // Une frame ratée ne doit jamais tuer la boucle de jeu
                console.warn(`⚠️ Détection "${kind}" ignorée pour cette frame :`, error);
            }
        }

        this._recordCost(performance.now() - started);
    }

    _activeDetectors() {
        const active = [];
        if (this.enablePose) active.push('pose');
        if (this.enableHands) active.push('hand');
        if (this.enableFace) active.push('face');
        return active;
    }

    /** Tourne entre les détecteurs actifs, un par cycle. */
    _nextDetector(active) {
        this._detectorCursor = (this._detectorCursor + 1) % active.length;
        return active[this._detectorCursor];
    }

    /**
     * Mémorise le coût d'une analyse et en déduit l'intervalle minimal
     * pour que l'IA ne dépasse pas sa part du temps disponible.
     */
    _recordCost(elapsed) {
        this.lastInferenceMs = elapsed;

        // Pour que l'analyse ne consomme qu'une part `maxLoadRatio` du temps,
        // il faut au moins `coût / part` millisecondes entre deux analyses.
        const target = elapsed / Math.max(0.05, CONFIG.vision.maxLoadRatio);
        this._detectionBudget = this._detectionBudget * 0.85 + target * 0.15;
    }

    /**
     * Coût d'un détecteur en particulier, et débit réellement obtenu.
     *
     * Le débit est MESURÉ sur une fenêtre glissante d'une seconde, pas
     * déduit du coût : entre le cadencement, les images sautées et les
     * analyses évitées, le calcul théorique et la réalité divergent — et
     * c'est justement l'écart qui renseigne.
     */
    _recordDetector(kind, ms) {
        const diag = this.diagnostics;
        if (!(kind in diag.cost)) return;

        diag.cost[kind] = diag.samples[kind] === 0 ? ms : diag.cost[kind] * 0.85 + ms * 0.15;
        diag.samples[kind]++;

        this._analysisCount++;
        const now = performance.now();
        if (!this._analysisWindowStart) this._analysisWindowStart = now;

        const elapsed = now - this._analysisWindowStart;
        if (elapsed >= 1000) {
            diag.analysesPerSec = (this._analysisCount * 1000) / elapsed;
            this._analysisCount = 0;
            this._analysisWindowStart = now;
        }
    }

    /**
     * Envoie l'image courante au worker de vision.
     *
     * Aucun plafond de charge ici : l'inférence ne bloque plus le rendu,
     * on est seulement limité par la cadence caméra et par le worker
     * lui-même (une seule image en vol, les autres sont sautées).
     */
    _pumpWorker(timestamp) {
        // Le client est momentanément absent pendant un changement de
        // délégué. Sans cette garde, la boucle de jeu lève, le moteur
        // l'attrape et se rabat sur le menu — en réécrivant au passage les
        // détecteurs demandés, ce qui sabotait silencieusement la mesure.
        if (!this.workerClient || this.workerClient.isBusy || this._grabbingFrame) return;
        if (timestamp - this._lastPumpTime < 1000 / this._maxFps) return;

        this._lastPumpTime = timestamp;
        this._videoFrameSeen = false;

        const ts = Math.max(Math.round(timestamp), this._lastTimestamp + 1);
        this._lastTimestamp = ts;

        // Le navigateur réduit l'image pendant le décodage : on transfère
        // 384×288 au lieu de 1280×720, soit huit fois moins de pixels.
        this._grabbingFrame = true;
        createImageBitmap(this.video, {
            resizeWidth: this._analysis.width,
            resizeHeight: this._analysis.height,
            resizeQuality: 'medium'
        }).then(
            (bitmap) => {
                this._grabbingFrame = false;

                // Le worker a pu disparaître pendant le décodage : l'image
                // se ferme à la main, sinon elle fuit.
                if (this.workerClient) this.workerClient.sendFrame(bitmap, ts);
                else bitmap.close();
            },
            (error) => {
                this._grabbingFrame = false;
                // Sans ce message, une capture qui échoue arrête tout le
                // suivi sans rien dire.
                if (!this._bitmapWarned) {
                    this._bitmapWarned = true;
                    console.warn('⚠️ Capture d\'image impossible :', error);
                }
            }
        );
    }

    /** Résultat d'analyse renvoyé par le worker. */
    _onWorkerResult({ kind, payload, ms, skipped }) {
        if (skipped || !kind) {
            if (skipped) this.skippedFrames++;
            return;
        }
        this._results[kind] = payload;
        this.versions[kind]++;
        this.lastInferenceMs = ms;
        this._recordDetector(kind, ms);
        this._lastDetectionTime = performance.now();
    }

    /** Prévient dès qu'une nouvelle image webcam est disponible. */
    _watchVideoFrames() {
        this._hasFrameCallback = typeof this.video.requestVideoFrameCallback === 'function';
        if (!this._hasFrameCallback) return;

        const onFrame = () => {
            this._videoFrameSeen = true;
            this._videoFrameId++;
            this.video.requestVideoFrameCallback(onFrame);
        };
        this.video.requestVideoFrameCallback(onFrame);
    }

    /**
     * Rattache chaque détection à un joueur.
     *
     * Le découpage par moitié d'écran était simple mais fragile : deux
     * personnes côte à côte, ou une seule qui traverse le milieu, et les
     * curseurs s'échangeaient. On compare désormais chaque détection à la
     * dernière position connue de chaque joueur, et on retient
     * l'appariement globalement le plus proche.
     *
     * @param {'pose'|'hand'|'face'} kind
     * @param {{x:number,y:number}[]} items - positions écran normalisées
     * @returns {number[]} indice de joueur pour chaque détection
     */
    _assign(kind, items) {
        const anchors = this._anchors[kind];
        const cost = (item, player) => {
            const anchor = anchors[player];
            if (!anchor.active) {
                // Aucun historique : on repart de la moitié d'écran, mais
                // à un coût volontairement plus élevé qu'un suivi établi.
                return CONFIG.input.reassignPenalty + Math.abs(item.x - (player === 0 ? 0.25 : 0.75));
            }
            return Math.hypot(item.x - anchor.x, item.y - anchor.y);
        };

        let assignment;
        if (items.length === 1) {
            assignment = [cost(items[0], 0) <= cost(items[0], 1) ? 0 : 1];
        } else {
            const straight = cost(items[0], 0) + cost(items[1], 1);
            const crossed = cost(items[0], 1) + cost(items[1], 0);
            assignment = straight <= crossed ? [0, 1] : [1, 0];
        }

        // Mémorisation pour la frame suivante
        const seen = new Set(assignment);
        assignment.forEach((player, i) => {
            const anchor = anchors[player];
            anchor.x = items[i].x;
            anchor.y = items[i].y;
            anchor.active = true;
            anchor.misses = 0;
        });
        anchors.forEach((anchor, player) => {
            if (seen.has(player)) return;
            if (++anchor.misses > CONFIG.input.lostFramesTolerance) anchor.active = false;
        });

        return assignment;
    }

    /** Oublie l'historique d'identité d'un type de détection. */
    _forgetAnchors(kind) {
        for (const anchor of this._anchors[kind]) {
            anchor.active = false;
            anchor.misses = 0;
        }
    }

    _applyPose(display, dt, p1, p2, draw) {
        const result = this._results.pose;
        const landmarks = result?.landmarks;
        if (!landmarks?.length) return;

        const targets = [p1, p2];
        const items = [];

        for (const lm of landmarks) {
            const nose = lm[0];
            if (!nose) continue;
            if (draw) this.drawPose(lm, display);
            items.push({ x: 1 - nose.x, y: nose.y, lm });
        }
        if (items.length === 0) return;

        this._assign('pose', items).forEach((playerId, i) => {
            const target = targets[playerId];
            const { x, y, lm } = items[i];
            const pos = display.toVirtual(x, y);

            target.detected = true;
            target.type = 'pose';
            this._place(target, pos.x, pos.y, dt);

            target.pose = { raw: lm };
            target.poseLandmarks = this._mirror(playerId, lm);
        });
    }

    /** Version miroir des landmarks, écrite dans un tampon réutilisé. */
    _mirror(playerId, landmarks) {
        const buffer = this._mirrorBuffers[playerId];
        for (let i = 0; i < landmarks.length; i++) {
            const source = landmarks[i];
            const point = buffer[i] || (buffer[i] = { x: 0, y: 0, z: 0, visibility: 1 });
            point.x = 1 - source.x;
            point.y = source.y;
            point.z = source.z;
            point.visibility = source.visibility;
        }
        buffer.length = landmarks.length;
        return buffer;
    }

    _applyHands(display, dt, p1, p2, draw) {
        const result = this._results.hand;
        const landmarks = result?.landmarks;
        if (!landmarks?.length) return;

        const targets = [p1, p2];
        const items = [];

        for (const lm of landmarks) {
            const tip = lm[8];    // bout de l'index
            const wrist = lm[0];  // poignet
            const middle = lm[9]; // base du majeur
            const thumb = lm[4];  // pouce
            if (!tip || !wrist || !middle || !thumb) continue;

            if (draw) this.drawHand(lm, display);

            // Le pincement se mesure EN PART DE MAIN, jamais en pixels.
            // Une main au fond de la pièce occupe deux fois moins d'image :
            // avec un seuil absolu, elle était considérée comme pincée en
            // permanence — d'où des validations intempestives dès qu'on
            // s'éloignait de la caméra.
            const handScale = Math.hypot(wrist.x - middle.x, wrist.y - middle.y) || 1e-3;

            items.push({
                x: 1 - tip.x,
                y: tip.y,
                lm,
                palmX: 1 - (wrist.x + middle.x) / 2,
                palmY: (wrist.y + middle.y) / 2,
                pinchDist: Math.hypot(thumb.x - tip.x, thumb.y - tip.y) / handScale
            });
        }
        if (items.length === 0) return;

        this._assign('hand', items).forEach((playerId, i) => {
            const target = targets[playerId];
            const item = items[i];

            const pos = display.toVirtual(item.x, item.y);
            const palmPos = display.toVirtual(item.palmX, item.palmY);
            const rawSize = Math.hypot(palmPos.x - pos.x, palmPos.y - pos.y);

            // La pose (corps entier) reste prioritaire pour la position principale
            const poseOwnsPosition = target.type === 'pose';
            if (!target.detected) {
                target.detected = true;
                target.type = 'hand';
            }

            if (!poseOwnsPosition) this._place(target, pos.x, pos.y, dt);

            target.z = this._zFilters[playerId].filter(this.getCalibratedZ(rawSize), dt);
            target.isClicking = this._pinch[playerId].update(item.pinchDist);

            target.hand = { raw: item.lm, x: pos.x, y: pos.y, pinchDistance: item.pinchDist };
            target.indexTip = poseOwnsPosition ? { x: pos.x, y: pos.y } : { x: target.x, y: target.y };
            target.handCenter = palmPos;
            target.raw = { size: rawSize };
        });
    }

    _applyFace(display, dt, p1, p2, draw) {
        const result = this._results.face;
        const landmarks = result?.faceLandmarks;
        if (!landmarks?.length) return;

        const targets = [p1, p2];
        const items = [];

        for (const lm of landmarks) {
            const nose = lm[1];
            const upperLip = lm[13];
            const lowerLip = lm[14];
            if (!nose || !upperLip || !lowerLip) continue;

            if (draw) this.drawFace(lm, display);
            items.push({
                x: 1 - nose.x,
                y: nose.y,
                lm,
                mouthDist: Math.hypot(upperLip.x - lowerLip.x, upperLip.y - lowerLip.y)
            });
        }
        if (items.length === 0) return;

        this._assign('face', items).forEach((playerId, i) => {
            const target = targets[playerId];
            const item = items[i];
            const pos = display.toVirtual(item.x, item.y);
            const mouthOpen = item.mouthDist > CONFIG.input.mouthOpenThreshold;

            if (!target.detected) {
                target.detected = true;
                target.type = 'face';
                this._place(target, pos.x, pos.y, dt);
            }

            target.face = { raw: item.lm, mouthOpen, nose: pos };
            if (target.type === 'face') target.isClicking = mouthOpen;
        });
    }

    // ---------- POST-TRAITEMENTS ----------

    /**
     * Joueur fantôme : un second joueur simulé, pour éprouver seul les jeux
     * à deux. Touche G.
     *
     * Deux défauts le rendaient inutilisable, et tous deux venaient du même
     * choix — décaler d'une demi-largeur :
     *
     *  - IL SORTAIT DE L'ÉCRAN. Joueur 1 à 722 px sur 1280, fantôme à 1362 :
     *    dès que le joueur occupe la moitié droite, le fantôme n'est plus
     *    visible. Il est maintenant le SYMÉTRIQUE du joueur par rapport à
     *    l'axe de l'écran : toujours visible, et dans l'autre moitié
     *    précisément quand le joueur est dans la sienne, ce que demandent
     *    les jeux à deux zones. Les deux se superposent quand le joueur est
     *    au centre, ce qui est sans conséquence : on y teste la présence
     *    d'un second joueur, pas un duel serré.
     *
     *  - SON CORPS RESTAIT COLLÉ AU JOUEUR 1. Les points du squelette, des
     *    mains et du visage étaient partagés par référence, sans décalage :
     *    un jeu de posture voyait donc deux joueurs au même endroit. Ils
     *    sont désormais recopiés en miroir, dans des tampons dédiés pour ne
     *    pas allouer à chaque image.
     */
    _applyGhost(display, p1, p2) {
        if (!this.useGhost || !p1.detected || p2.detected) return;

        const sym = (x) => display.virtW - x;

        p2.detected = true;
        p2.type = p1.type;
        p2.isClicking = p1.isClicking;
        p2.x = sym(p1.x);
        p2.y = p1.y;
        p2.z = p1.z;
        if (p1.indexTip) p2.indexTip = { x: sym(p1.indexTip.x), y: p1.indexTip.y };
        if (p1.handCenter) p2.handCenter = { x: sym(p1.handCenter.x), y: p1.handCenter.y };
        p2.raw = p1.raw;

        // Les points sont normalisés : leur symétrique est `1 - x`.
        p2.poseLandmarks = this._ghostLandmarks('pose', p1.poseLandmarks);
        p2.pose = p1.pose ? { ...p1.pose, raw: this._ghostLandmarks('poseRaw', p1.pose.raw) } : null;
        p2.hand = p1.hand ? { ...p1.hand, raw: this._ghostLandmarks('hand', p1.hand.raw) } : null;
        p2.face = p1.face ? { ...p1.face, raw: this._ghostLandmarks('face', p1.face.raw) } : null;
    }

    /** Copie en miroir d'une liste de points, dans un tampon réutilisé. */
    _ghostLandmarks(clef, landmarks) {
        if (!landmarks?.length) return landmarks ?? null;

        this._ghostBuffers = this._ghostBuffers || {};
        const buffer = this._ghostBuffers[clef] || (this._ghostBuffers[clef] = []);
        for (let i = 0; i < landmarks.length; i++) {
            const source = landmarks[i];
            const point = buffer[i] || (buffer[i] = { x: 0, y: 0, z: 0, visibility: 1 });
            point.x = 1 - source.x;
            point.y = source.y;
            point.z = source.z;
            point.visibility = source.visibility;
        }
        buffer.length = landmarks.length;
        return buffer;
    }

    /**
     * L'IA rate régulièrement une frame ou deux. Sans mémoire, le curseur
     * clignote et les jeux croient que le joueur est parti.
     */
    _applyDetectionMemory(players) {
        players.forEach((player, i) => {
            if (player.detected) {
                this._lostFrames[i] = 0;
                this._lastGoodPlayers[i] = player;
                return;
            }

            const memory = this._lastGoodPlayers[i];
            if (memory && this._lostFrames[i] < CONFIG.input.lostFramesTolerance) {
                this._lostFrames[i]++;
                Object.assign(player, memory, { id: player.id, isClicking: false });
            } else {
                // Joueur vraiment parti : on repart de zéro, sinon son
                // prochain retour serait interpolé depuis une position
                // périmée à l'autre bout de l'écran.
                this._forgetPlayer(i);
            }
        });
    }

    /**
     * Oublie tout ce qu'on gardait d'un joueur : position lissée, profondeur,
     * état de pincement. Sans quoi son prochain retour serait interpolé
     * depuis une position périmée, à l'autre bout de l'écran.
     */
    _forgetPlayer(index) {
        this._lastGoodPlayers[index] = null;
        this._filters[index].reset();
        this._zFilters[index].reset();
        this._pinch[index].reset();
    }

    // ==========================================================
    //  D. DESSIN DU RETOUR VISUEL
    // ==========================================================

    drawHand(landmarks, display) {
        const ctx = this.feedbackCtx;
        const canvas = this.feedbackCanvas;
        ctx.strokeStyle = 'rgba(230, 235, 240, 0.85)';
        ctx.lineWidth = 2.5;
        ctx.lineCap = 'round';

        const chains = [[0, 1, 2, 3, 4], [0, 5, 6, 7, 8], [5, 9, 13, 17], [0, 17, 18, 19, 20], [9, 10, 11, 12], [13, 14, 15, 16]];
        for (const chain of chains) {
            ctx.beginPath();
            for (let i = 0; i < chain.length; i++) {
                const lm = landmarks[chain[i]];
                if (!lm) continue;
                const p = display.toFeedback(1 - lm.x, lm.y, canvas);
                if (i === 0) ctx.moveTo(p.x, p.y);
                else ctx.lineTo(p.x, p.y);
            }
            ctx.stroke();
        }
    }

    drawPose(landmarks, display) {
        const ctx = this.feedbackCtx;
        const canvas = this.feedbackCanvas;
        ctx.strokeStyle = 'rgba(180, 200, 215, 0.55)';
        ctx.lineWidth = 3;

        const bones = [[11, 12], [11, 23], [12, 24], [23, 24], [11, 13], [13, 15], [12, 14], [14, 16]];
        ctx.beginPath();
        for (const [i, j] of bones) {
            if (!landmarks[i] || !landmarks[j]) continue;
            const a = display.toFeedback(1 - landmarks[i].x, landmarks[i].y, canvas);
            const b = display.toFeedback(1 - landmarks[j].x, landmarks[j].y, canvas);
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
        }
        ctx.stroke();
    }

    /**
     * Squelette Kinect, les deux côtés de couleurs différentes et étiquetés.
     *
     * « Inversé » peut vouloir dire deux choses, qui n'ont pas le même
     * remède : le pointeur part du mauvais côté de l'écran, ou bien les
     * côtés gauche et droit sont intervertis. Lever la main droite et lire
     * la lettre qui s'y affiche tranche en une seconde.
     */
    drawKinectPose(landmarks, display) {
        const ctx = this.feedbackCtx;
        const canvas = this.feedbackCanvas;
        const at = (index) => {
            const lm = landmarks[index];
            if (!lm || !lm.visibility) return null;
            return display.toFeedback(1 - lm.x, lm.y, canvas);
        };

        ctx.save();
        ctx.lineWidth = 3;
        ctx.lineCap = 'round';

        for (const { bones, color } of KINECT_BONES) {
            ctx.strokeStyle = color;
            ctx.beginPath();
            for (const [i, j] of bones) {
                const a = at(i);
                const b = at(j);
                if (!a || !b) continue;
                ctx.moveTo(a.x, a.y);
                ctx.lineTo(b.x, b.y);
            }
            ctx.stroke();
        }

        // Les lettres, posées aux poignets : c'est le test décisif.
        ctx.font = '700 15px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';

        for (const [index, letter, color] of [[15, 'G', COLOR_LEFT], [16, 'D', COLOR_RIGHT]]) {
            const point = at(index);
            if (!point) continue;

            ctx.fillStyle = 'rgba(8, 12, 18, 0.75)';
            ctx.beginPath();
            ctx.arc(point.x, point.y, 11, 0, Math.PI * 2);
            ctx.fill();

            ctx.fillStyle = color;
            ctx.fillText(letter, point.x, point.y);
        }

        ctx.restore();
    }

    drawFace(landmarks, display) {
        const ctx = this.feedbackCtx;
        const canvas = this.feedbackCanvas;
        ctx.lineWidth = 1.2;

        for (const zone of FACE_ZONES) {
            ctx.strokeStyle = zone.color;
            ctx.beginPath();
            for (const chain of zone.paths) {
                for (let i = 0; i < chain.length; i++) {
                    const lm = landmarks[chain[i]];
                    if (!lm) continue;
                    const p = display.toFeedback(1 - lm.x, lm.y, canvas);
                    if (i === 0) ctx.moveTo(p.x, p.y);
                    else ctx.lineTo(p.x, p.y);
                }
            }
            ctx.stroke();
        }
        ctx.lineWidth = 1;
    }

    // ==========================================================
    //  E. INITIALISATION
    // ==========================================================

    /**
     * @param {(msg: string, progress: number) => void} [onStatus] - retour visuel pendant le boot
     * @returns {Promise<'vision'|'fallback'>} le mode réellement actif
     */
    async initialize(onStatus = () => {}) {
        // La Kinect passe avant la webcam : quand elle est là, elle fait le
        // suivi sur son propre matériel et dispense la borne de toute
        // inférence. On garde malgré tout la webcam ouverte pour l'image de
        // fond — c'est l'analyse qui coûte cher, pas l'affichage.
        if (this._kinectWanted()) {
            onStatus('RECHERCHE DU PONT KINECT...', 20);

            if (await this._tryKinect()) {
                try {
                    onStatus('OUVERTURE DE LA CAMÉRA...', 65);
                    await this._setupCamera();
                    this._watchVideoFrames();
                } catch (error) {
                    // Sans webcam, la Kinect pilote quand même : les jeux
                    // perdent leur décor, pas leurs commandes.
                    this.feedbackCanvas.style.display = 'none';
                    console.warn('⚠️ Kinect sans image de fond :', error?.message || error);
                }

                this.mode = 'kinect';
                this.isReady = true;
                console.log('✅ InputSystem : mode KINECT (squelette fourni par le pont)');
                return this.mode;
            }
        }

        try {
            onStatus('CHARGEMENT DES MODÈLES IA...', 35);
            await this._loadVisionModels(onStatus);

            onStatus('OUVERTURE DE LA CAMÉRA...', 65);
            await this._setupCamera();

            this._watchVideoFrames();
            this.mode = 'vision';
            this.isReady = true;
            console.log('✅ InputSystem : mode VISION (2 joueurs, fantôme via G)');
        } catch (error) {
            this.mode = 'fallback';
            this.isReady = true;
            this.fallbackReason = this._describeFailure(error);
            this.fallback.enable();
            this.feedbackCanvas.style.display = 'none';
            console.warn(`⚠️ InputSystem : mode SOURIS/CLAVIER — ${this.fallbackReason}`, error);
        }

        return this.mode;
    }

    /**
     * Ouvre le pont Kinect et attend qu'il se manifeste.
     *
     * Une WebSocket ouverte ne prouve rien : le pont peut tourner sans
     * capteur et ne jamais rien émettre. On attend du trafic.
     *
     * @returns {Promise<boolean>}
     */
    /** Faut-il seulement chercher le pont ? (voir CONFIG.kinect.enabled) */
    _kinectWanted() {
        const setting = CONFIG.kinect?.enabled;
        if (setting === true) return true;
        if (setting !== 'auto') return false;

        return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(location.hostname);
    }

    async _tryKinect() {
        this.kinect = new KinectInput({ port: CONFIG.kinect.port });
        this.kinect.connect();

        const deadline = performance.now() + CONFIG.kinect.waitMs;
        while (performance.now() < deadline) {
            if (this.kinect.available) return true;
            await new Promise((resolve) => setTimeout(resolve, 100));
        }

        this.kinect.dispose();
        this.kinect = null;
        return false;
    }

    /** Force le mode souris/clavier (bouton "continuer sans caméra"). */
    useFallback(reason = 'Mode sans caméra activé manuellement.') {
        this.releaseCamera();
        this.mode = 'fallback';
        this.isReady = true;
        this.fallbackReason = reason;
        this.fallback.enable();
        this.feedbackCanvas.style.display = 'none';
    }

    /**
     * Charge les trois détecteurs.
     *
     * On tente d'abord les fichiers locaux (`npm run setup`), puis, s'ils
     * manquent, le CDN officiel MediaPipe : un déploiement statique où les
     * modèles ne sont pas versionnés reste ainsi pleinement jouable.
     */
    async _loadVisionModels(onStatus = () => {}) {
        const sources = [{ label: 'local', ...this._localSources() }];
        if (CONFIG.vision.useCdnFallback) sources.push({ label: 'cdn', ...this._cdnSources() });

        let lastError = null;

        // 1. Web Worker : l'inférence ne bloquera jamais le rendu
        if (VisionWorkerClient.isSupported) {
            for (const source of sources) {
                try {
                    if (source.label === 'cdn') {
                        console.warn('⚠️ Modèles locaux absents, repli sur le CDN MediaPipe.');
                        onStatus('MODÈLES IA : TÉLÉCHARGEMENT...', 45);
                    }
                    await this._initWorker(source);
                    this.backend = 'worker';
                    this.modelSource = source.label;
                    this._activeSource = source;
                    console.log('✅ Vision : inférence dans un Web Worker.');
                    return;
                } catch (error) {
                    lastError = error;
                }
            }
            console.warn('⚠️ Worker de vision indisponible, inférence sur le thread principal.', lastError);
        }

        // 2. Secours : chemin synchrone historique
        for (const source of sources) {
            try {
                if (source.label === 'cdn') onStatus('MODÈLES IA : TÉLÉCHARGEMENT...', 45);
                await this._createLandmarkers(source);
                this.backend = 'main';
                this.modelSource = source.label;
                return;
            } catch (error) {
                lastError = error;
            }
        }

        // MediaPipe rejette parfois avec un Event nu, illisible pour
        // l'utilisateur : on renvoie une cause explicite.
        throw Object.assign(new Error('MODELS_UNAVAILABLE'), { cause: lastError });
    }

    async _initWorker({ wasm, models, label }) {
        // Le worker résout les chemins relatifs depuis SON dossier :
        // on lui donne des URL absolues, calculées depuis la page.
        const absolute = (path) => new URL(path, document.baseURI).href;
        const resolve = (set) => ({
            hand: absolute(set.hand), pose: absolute(set.pose), face: absolute(set.face)
        });

        this.workerClient = new VisionWorkerClient();
        this.workerClient.onResult = (msg) => this._onWorkerResult(msg);
        this.workerClient.onModel = ({ kind, delegate, source, tries, loadMs }) => {
            this.diagnostics.models[kind] = { delegate, source, tries, loadMs };

            // Le worker a dû se rabattre : la configuration demandait un
            // délégué, il a fallu en essayer un autre, ou aller chercher le
            // modèle ailleurs. Silencieux jusqu'ici, et pourtant décisif.
            if (tries > 1) {
                this.diagnostics.warnings.push(
                    `${kind} : ${tries} tentatives avant d'aboutir sur ${delegate}`
                );
            }
        };

        this.diagnostics.renderer = detectRenderer();

        // Une mesure faite sur CETTE machine prime sur toute règle écrite
        // d'avance : c'est le seul juge fiable, le GPU pouvant être plus
        // lent que le processeur sans qu'aucun indice ne l'annonce.
        const memorise = this.rememberedDelegate();
        const delegate = this._delegateOverride || memorise?.delegate || resolveDelegate();
        this.diagnostics.delegateAsked = delegate;
        this.diagnostics.delegateMeasured = memorise || null;

        try {
            await this.workerClient.init({
                staticThreshold: CONFIG.vision.staticThreshold,
                staticMaxSkipMs: CONFIG.vision.staticMaxSkipMs,
                wasm: absolute(wasm),
                models: resolve(models),
                // Les modèles étant chargés un par un, à la demande, un
                // fichier local manquant ne se découvre plus au démarrage :
                // le worker garde donc l'adresse de secours sous la main.
                fallbackModels: label === 'local' && CONFIG.vision.useCdnFallback
                    ? resolve(CONFIG.vision.cdn.models)
                    : null,
                delegate,
                players: this.trackedPlayers,
                warmup: this._activeDetectors()[0] || 'hand',
                analysisWidth: this._analysis.width,
                analysisHeight: this._analysis.height
            });
        } catch (error) {
            this.workerClient = null;
            throw error;
        }

        this.workerClient.setConfig({
            hands: this.enableHands,
            pose: this.enablePose,
            face: this.enableFace
        });
        this._lastPumpTime = 0;
    }

    _localSources() {
        return { wasm: CONFIG.vision.wasmPath, models: CONFIG.vision.models };
    }

    _cdnSources() {
        return {
            wasm: CONFIG.vision.cdn.wasm.replace('VERSION', CONFIG.vision.version),
            models: CONFIG.vision.cdn.models
        };
    }

    /**
     * Prépare le chemin synchrone de secours.
     *
     * Aucun modèle n'est chargé ici : chacun pèse plusieurs mégaoctets et
     * mobilise sa propre mémoire GPU. On ne charge que ce que le jeu en
     * cours demande, au moment où il le demande.
     */
    async _createLandmarkers({ wasm, models, label }) {
        this._delegate = resolveDelegate();
        this.diagnostics.delegateAsked = this._delegate;
        this.diagnostics.renderer = detectRenderer();
        this._modelPaths = models;
        this._fallbackModelPaths = label === 'local' && CONFIG.vision.useCdnFallback
            ? CONFIG.vision.cdn.models
            : null;
        this._visionResolver = await FilesetResolver.forVisionTasks(wasm);
        this._loading = { hand: null, pose: null, face: null };

        await this._ensureLandmarkers();
    }

    /** Charge les détecteurs manquants parmi ceux que le jeu réclame. */
    async _ensureLandmarkers() {
        if (!this._visionResolver) return;

        const wanted = this._activeDetectors();
        await Promise.all(wanted.map((kind) => this._loadLandmarker(kind)));
    }

    _loadLandmarker(kind) {
        if (this[`${kind}Landmarker`]) return Promise.resolve();
        this._loading = this._loading || { hand: null, pose: null, face: null };
        if (this._loading[kind]) return this._loading[kind];

        const vision = this._visionResolver;
        const count = this.trackedPlayers;

        const build = (modelAssetPath) => {
            const baseOptions = { modelAssetPath, delegate: this._delegate };
            if (kind === 'hand') {
                return HandLandmarker.createFromOptions(vision, {
                    baseOptions, runningMode: 'VIDEO', numHands: count, minHandDetectionConfidence: 0.5
                });
            }
            if (kind === 'pose') {
                return PoseLandmarker.createFromOptions(vision, {
                    baseOptions, runningMode: 'VIDEO', numPoses: count, minPoseDetectionConfidence: 0.5
                });
            }
            return FaceLandmarker.createFromOptions(vision, {
                baseOptions, runningMode: 'VIDEO', numFaces: count,
                outputFaceBlendshapes: false, outputFacialTransformationMatrixes: false
            });
        };

        // Fichier local absent : le CDN prend le relais pour ce modèle-là.
        const fallback = this._fallbackModelPaths?.[kind];
        this._loading[kind] = build(this._modelPaths[kind])
            .catch((error) => (fallback ? build(fallback) : Promise.reject(error)))
            .then((landmarker) => {
                this[`${kind}Landmarker`] = landmarker;
                this._loading[kind] = null;
            }, (error) => {
                this._loading[kind] = null;
                throw error;
            });

        return this._loading[kind];
    }

    async _setupCamera() {
        if (!navigator.mediaDevices?.getUserMedia) {
            throw new Error('CAMERA_UNSUPPORTED');
        }

        const stream = await navigator.mediaDevices.getUserMedia({
            video: {
                width: { ideal: this._cameraSize.width },
                height: { ideal: this._cameraSize.height },
                facingMode: 'user'
            }
        });

        this.stream = stream;
        this.video.srcObject = stream;

        // Ce qu'on demande et ce qu'on obtient ne coïncident pas toujours :
        // une webcam qui ne sait pas faire du 960×540 rend autre chose sans
        // prévenir, et on décode alors plus de pixels que prévu.
        const settings = stream.getVideoTracks()[0]?.getSettings?.();
        if (settings) {
            this.diagnostics.cameraActual = {
                width: settings.width,
                height: settings.height,
                frameRate: settings.frameRate
            };
        }

        await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('CAMERA_TIMEOUT')), 10000);
            this.video.onloadedmetadata = () => {
                this.video.play()
                    .then(() => { clearTimeout(timeout); resolve(); })
                    .catch((err) => { clearTimeout(timeout); reject(err); });
            };
        });
    }

    releaseCamera() {
        if (this.stream) {
            this.stream.getTracks().forEach((track) => track.stop());
            this.stream = null;
        }
    }

    _describeFailure(error) {
        const message = String(error?.message || error);

        if (error?.name === 'NotAllowedError') return "Accès à la caméra refusé.";
        if (error?.name === 'NotFoundError') return "Aucune caméra détectée.";
        if (message.includes('CAMERA_UNSUPPORTED')) return "Caméra indisponible (le HTTPS ou localhost est requis).";
        if (message.includes('CAMERA_TIMEOUT')) return "La caméra n'a pas démarré à temps.";
        if (/fetch|404|Failed to load|network|MODELS_UNAVAILABLE/i.test(message)) {
            return 'Modèles IA inaccessibles — lancez `npm run setup`, ou vérifiez votre connexion.';
        }
        return `Vision indisponible (${message}).`;
    }
}

const noop = () => {};

/** Dernière position connue d'un joueur pour un type de détection. */
const emptyAnchor = () => ({ x: 0.5, y: 0.5, active: false, misses: 0 });

/**
 * Choisit le délégué d'inférence.
 *
 * Le GPU gagne toujours… quand il y en a un. Sur une machine sans pilote
 * graphique, le navigateur émule WebGL par logiciel (SwiftShader, llvmpipe) :
 * l'inférence « GPU » passe alors par une couche d'émulation, plus lente que
 * le chemin CPU natif de MediaPipe, qui utilise, lui, toutes les unités
 * vectorielles du processeur.
 */
function resolveDelegate() {
    const wanted = CONFIG.vision.delegate;
    if (wanted === 'GPU' || wanted === 'CPU') return wanted;

    const renderer = detectRenderer();
    if (renderer && /swiftshader|llvmpipe|softpipe|basic render|software/i.test(renderer)) {
        console.log(`⚙️ INPUTS: WebGL logiciel (${renderer}) → inférence sur le processeur`);
        return 'CPU';
    }
    return 'GPU';
}

/** Nom de la carte graphique vue par WebGL, ou null. */
function detectRenderer() {
    try {
        const canvas = document.createElement('canvas');
        const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
        if (!gl) return null;

        const info = gl.getExtension('WEBGL_debug_renderer_info');
        const name = info
            ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL)
            : gl.getParameter(gl.RENDERER);

        // Un contexte WebGL de plus compte dans le quota du navigateur
        gl.getExtension('WEBGL_lose_context')?.loseContext();
        return String(name || '');
    } catch (error) {
        return null;
    }
}

/** Tracé du maillage facial pour la vignette de debug. */
/** Ambre pour le côté gauche de la personne, cyan pour son côté droit. */
/** Patience maximale pour une mesure d'étalonnage, en millisecondes. */
const CALIBRATION_TIMEOUT = 12000;
const WARMUP_SAMPLES = 8;   // images jetées avant de chronométrer

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const COLOR_LEFT = '#d9a441';
const COLOR_RIGHT = '#5fc9d9';

/**
 * Os du squelette Kinect, en indices MediaPipe, groupés par côté.
 * Le tronc reste neutre : il n'a pas de latéralité à montrer.
 */
const KINECT_BONES = [
    {
        color: 'rgba(180, 200, 215, 0.5)',
        bones: [[11, 12], [11, 23], [12, 24], [23, 24], [0, 11], [0, 12]]
    },
    {
        color: COLOR_LEFT,
        bones: [[11, 13], [13, 15], [15, 19], [23, 25], [25, 27], [27, 31]]
    },
    {
        color: COLOR_RIGHT,
        bones: [[12, 14], [14, 16], [16, 20], [24, 26], [26, 28], [28, 32]]
    }
];

const FACE_ZONES = [
    {
        color: 'rgba(200, 212, 222, 0.5)',
        paths: [[10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109, 10]]
    },
    {
        color: 'rgba(194, 168, 130, 0.55)',
        paths: [[70, 63, 105, 66, 107, 55, 65, 52, 53, 46], [336, 296, 334, 293, 300, 276, 283, 282, 295, 285]]
    },
    {
        color: 'rgba(143, 166, 184, 0.7)',
        paths: [[33, 246, 161, 160, 159, 158, 157, 173, 133, 155, 154, 153, 145, 144, 163, 7, 33], [263, 466, 388, 387, 386, 385, 384, 398, 362, 382, 381, 380, 374, 373, 390, 249, 263]]
    },
    {
        color: 'rgba(168, 188, 201, 0.45)',
        paths: [[168, 6, 197, 195, 5], [64, 98, 97, 2, 326, 327, 294]]
    },
    {
        color: 'rgba(192, 138, 134, 0.6)',
        paths: [[61, 185, 40, 39, 37, 0, 267, 269, 270, 409, 291, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 61], [78, 191, 80, 81, 82, 13, 312, 311, 310, 415, 308, 324, 318, 402, 317, 14, 87, 178, 88, 95, 78]]
    }
];
