/**
 * ENTRÉE KINECT
 *
 * Troisième source d'entrée, après la webcam et le clavier/souris. Elle
 * adopte délibérément l'interface de `FallbackInput` — un `sample(dt)` qui
 * rend des détections — plutôt que d'ouvrir un chemin à elle dans
 * `InputSystem`.
 *
 * C'est le point important. Le projet souffre déjà d'avoir deux chemins
 * d'inférence parallèles, chacun avec son chargement et ses replis ; un
 * troisième pour la Kinect doublerait le mal. En se coulant dans le moule
 * du clavier, la Kinect hérite gratuitement de tout ce qui vit en aval :
 * lissage, hystérésis du pincement, identité des joueurs, miroir, vitesse.
 * Aucun jeu ne change.
 *
 * Ce que la Kinect fournit, et ce qu'elle ne fournit pas :
 *
 *   - le squelette, en 25 articulations, projetées par le pont dans le
 *     repère de l'image couleur. Il couvre les cinq jeux de pose.
 *   - l'état des mains (ouverte / fermée / lasso), calculé par le capteur
 *     lui-même, qui remplace la mesure du pincement.
 *   - AUCUN visage. La trame « corps » n'en porte pas, donc les deux jeux
 *     qui en dépendent — Noisettes et Grimaces — restent hors d'atteinte
 *     jusqu'à ce que le pont expose la trame « visage » du SDK.
 */
import { CONFIG } from '../core/Config.js';
import { OneEuroFilter, Vec2Filter } from './filters.js';

/** Nombre de points d'un squelette MediaPipe, que l'on imite. */
const POSE_POINTS = 33;
const HAND_POINTS = 21;

/* Le maillage facial de MediaPipe compte 468 points ; la Kinect en donne
   cinq. On ne remplit donc que les indices dont les jeux se servent — les
   mêmes que ceux fabriqués pour le clavier dans FallbackInput, ce qui prouve
   au passage que ce sous-ensemble suffit. */
const FACE_POINTS = 468;

/* Les points de visage sont normalisés séparément sur la largeur et la
   hauteur du flux couleur, en 16/9. Multiplier l'ordonnée par ce facteur
   ramène les deux axes à la même unité, condition sans laquelle une
   rotation n'en est pas une. */
const Y_SQUARE = 9 / 16;

/**
 * Filtres du repère du visage.
 *
 * Les cinq points du capteur tremblent de quelques pixels, et la
 * construction du maillage amplifie ce bruit : les points extrêmes sont
 * posés à deux écarts d'yeux du nez, donc tout tressaillement de l'axe y
 * est doublé. Lisser le REPÈRE plutôt que chaque point garde le visage
 * rigide, coûte quatre filtres au lieu de treize, et traite le bruit là où
 * il est amplifié plutôt qu'après coup.
 *
 * Les coupures tiennent compte du bruit propre à chaque grandeur, mesuré
 * plutôt que supposé. L'orientation est la plus bruitée de loin : l'écart
 * entre les yeux ne fait que cent trente pixels, de sorte qu'un
 * tressaillement de quatre pixels par œil se traduit par près de trois
 * degrés, qu'une échelle de deux écarts reporte ensuite aux extrémités du
 * visage. Elle est donc filtrée fermement, de même que l'échelle, dont tout
 * mouvement est du bruit puisqu'un visage ne change pas de taille.
 *
 * Ce filtrage appuyé ne coûte aucune réactivité là où elle compte : les
 * expressions ne viennent pas de cette géométrie mais des verdicts du
 * capteur, qui ne passent par aucun filtre. Une bouche s'ouvre donc sans
 * retard, même si le repère du visage, lui, est tenu fermement.
 *
 * Le cosinus et le sinus sont filtrés séparément plutôt que l'angle, ce qui
 * évite le saut de ±180° au passage du demi-tour.
 */
/**
 * Lissage des articulations, plus souple que celui du visage.
 *
 * Un visage ne se déplace guère ; un gardien de but plonge. La coupure au
 * repos reste donc haute et la réactivité à la vitesse forte, de sorte que
 * le filtre s'efface dès que le membre part — c'est précisément ce que le
 * filtre « 1 € » sait faire, et la raison de le préférer ici à une moyenne
 * glissante.
 */
const POSE_SMOOTHING = { minCutoff: 1.5, beta: 0.05 };

/** Mesures d'échelle conservées quand le squelette manque : deux secondes. */
const SPAN_WINDOW = 120;

// Garde-fou d'échelle. Un facteur de 1,6 laisse passer un rapprochement
// franc — la taille apparente double en moins d'une seconde quand on
// s'approche vite — et arrête un pic d'une image. La bande se construit sur
// deux secondes avant de mordre, le temps qu'une médiane ait un sens.
const SPAN_GARDE_FACTEUR = 1.6;
const SPAN_GARDE_WINDOW = 60;
const SPAN_GARDE_MIN = 60;

/**
 * Mesures conservées pour le rapport visage/squelette : dix secondes.
 *
 * Long à dessein. Ce rapport ne dépend que de la personne, donc sa médiane
 * n'a aucune raison de réagir vite ; et plus la fenêtre est longue, plus le
 * visage neutre y domine les grimaces.
 */
const RATIO_WINDOW = 600;

/**
 * Médiane glissante : ajoute une mesure et rend la valeur médiane.
 *
 * Préférée à une moyenne parce qu'elle ignore les écarts passagers au lieu
 * de les diluer. Une bouche ouverte une seconde sur deux ne déplace pas la
 * médiane ; un pas en avant, si.
 */
/**
 * Un point de visage utilisable : dans le cadre, et pas sur l'origine, que
 * le moteur de visage de la Kinect rend quand son ajustement se dégrade.
 */
function valide(point) {
    return Number.isFinite(point.nx) && Number.isFinite(point.ny)
        && point.nx > 0 && point.nx < 1
        && point.ny > 0 && point.ny < 1;
}

function medianeDe(fenetre) {
    const triee = [...fenetre].sort((a, b) => a - b);
    const milieu = triee.length >> 1;
    return triee.length % 2 ? triee[milieu] : (triee[milieu - 1] + triee[milieu]) / 2;
}

function mediane(fenetre, valeur, taille) {
    fenetre.push(valeur);
    if (fenetre.length > taille) fenetre.shift();
    return medianeDe(fenetre);
}

/**
 * Avance qu'une main doit prendre sur l'autre pour lui ravir le pointage,
 * en fraction de la hauteur d'image. Trois pour cent valent une trentaine
 * de pixels : au-delà du tremblement du capteur, en deçà d'un geste voulu.
 */
const HAND_SWITCH_MARGIN = 0.03;

/**
 * Durée pendant laquelle le prétendant doit tenir son avance avant de
 * ravir le pointage, en SECONDES — `sample` reçoit son dt ainsi.
 *
 * Un quart de seconde : au-dessus de tout tremblement, et bien en dessous
 * du temps qu'on met à changer de main volontairement. Le pointage se
 * transmet donc sans qu'on le sente, et ne vacille plus.
 */
const HAND_SWITCH_DELAY = 0.25;

/**
 * Durées de confirmation du verdict de bouche, en secondes.
 *
 * Inégales à dessein : ouvrir la bouche est le geste de jeu et doit répondre
 * tout de suite, deux images suffisent à écarter un faux positif isolé. La
 * refermer peut attendre un peu plus, car c'est ce délai qui empêche une
 * bouche ouverte de se refermer au milieu d'une bouchée.
 */
/**
 * Combien de temps la page garde le dernier masque, en secondes.
 *
 * Calé sur le pire trou mesuré sur la borne — 2119 ms — avec une marge : en
 * deçà, le masque clignoterait encore ; bien au-delà, il resterait affiché
 * alors que le joueur est parti.
 */
const RETENUE_VISAGE_S = 2.5;

/**
 * Au-delà de combien de temps sans message le corps est tenu pour périmé.
 *
 * Le pont envoie trente images par seconde : un demi-seconde, c'est une
 * quinzaine de messages manqués, bien plus qu'un à-coup. Passé ce délai le
 * squelette disparaît — sans changer de source, donc sans rien faire
 * clignoter.
 */
const CORPS_PERIMES_MS = 500;

/**
 * Au-delà de combien de temps sans message la source change pour le clavier.
 *
 * Bien plus long, parce qu'un changement de source se voit et se subit : à
 * six cents millisecondes, la borne faisait l'aller-retour à chaque trou du
 * pont. Cinq secondes, c'est un pont vraiment parti, pas un hoquet.
 */
const BASCULE_SOURCE_MS = 5000;


const MOUTH_OPEN_DELAY = 0.07;
const MOUTH_CLOSE_DELAY = 0.20;

function newFaceFilters() {
    return {
        cx: new OneEuroFilter({ minCutoff: 0.8, beta: 0.012 }),
        cy: new OneEuroFilter({ minCutoff: 0.8, beta: 0.012 }),
        span: new OneEuroFilter({ minCutoff: 0.25, beta: 0.003 }),

        // L'étalon tête-cou est court — quatre centièmes de largeur
        // d'image — donc le tremblement des deux articulations y pèse
        // près de cinq pour cent. Il ne varie pourtant qu'avec
        // l'éloignement, donc on le filtre fermement avant de bâtir
        // l'échelle dessus.
        headNeck: new OneEuroFilter({ minCutoff: 0.3, beta: 0.004 }),
        cos: new OneEuroFilter({ minCutoff: 0.3, beta: 0.004 }),
        sin: new OneEuroFilter({ minCutoff: 0.3, beta: 0.004 })
    };
}

/**
 * Articulation Kinect → indice MediaPipe.
 *
 * Les deux conventions nomment « gauche » le côté gauche de la personne,
 * pas celui de l'image : la correspondance est donc directe, sans
 * croisement. Les points que la Kinect ignore (yeux, oreilles, bouche)
 * restent à zéro et marqués invisibles.
 */
const POSE_MAP = {
    head: 0,            // MediaPipe place le nez ici ; la Kinect, le centre
                        // de la tête. L'écart est de quelques centimètres et
                        // aucun jeu de pose ne vise le nez au pixel près.
    shoulderLeft: 11, shoulderRight: 12,
    elbowLeft: 13, elbowRight: 14,
    wristLeft: 15, wristRight: 16,
    handLeft: 17, handRight: 18,          // MediaPipe : auriculaire
    handTipLeft: 19, handTipRight: 20,    // MediaPipe : index
    thumbLeft: 21, thumbRight: 22,
    hipLeft: 23, hipRight: 24,
    kneeLeft: 25, kneeRight: 26,
    ankleLeft: 27, ankleRight: 28,
    footLeft: 31, footRight: 32
};

export class KinectInput {
    constructor(options = {}) {
        this.port = options.port || CONFIG.kinect?.port || 8181;

        // UN SEUL NOM D'HÔTE POUR TOUS LES FLUX.
        //
        // Le pont déclare « http://localhost:<port>/ » et HttpListener
        // compare l'en-tête Host au préfixe : une demande à 127.0.0.1 est
        // refusée alors que le port répond. Le laboratoire demandait les
        // images à 127.0.0.1 pendant que le squelette arrivait par
        // localhost — il recevait donc le squelette, croyait le pont absent
        // et dessinait par-dessus la webcam. Une seule source, et la
        // divergence n'est plus possible.
        this.host = options.host || CONFIG.kinect?.host || 'localhost';

        /**
         * Inversion horizontale, appliquée à la source pour que le squelette,
         * la main et le pointeur restent d'accord entre eux.
         *
         * La Kinect projette ses articulations dans son image couleur, non
         * miroitée comme une photo — donc dans le repère de MediaPipe, et
         * cette bascule devrait rester à false. Elle existe parce que
         * l'équivalence se vérifie à l'œil, pas par le raisonnement.
         */
        this.mirror = options.mirror ?? CONFIG.kinect?.mirror ?? false;

        this.socket = null;
        this.connected = false;
        this.bodies = [];
        this.lastMessageAt = 0;
        this.messageCount = 0;

        // Ce que le pont coute hors de la boucle de rendu : lecture des
        // messages et decodage de l image couleur, cumules entre deux
        // relevés. Voir coutHorsBoucle().
        this._cumulMessages = 0;
        this._cumulDecodage = 0;
        this._cumulDepuis = 0;
        this._dernierCout = null;

        /** Associe un identifiant de corps Kinect à une place de joueur. */
        this._slots = [null, null];

        // Tampons réutilisés : à 30 Hz, allouer deux squelettes par image
        // ferait travailler le ramasse-miettes pour rien.
        this._buffers = [0, 1].map(() => ({
            pose: makePoints(POSE_POINTS),
            hand: makePoints(HAND_POINTS),
            face: makePoints(FACE_POINTS),
            faceFrame: newFaceFilters(),
            poseFilters: [],
            ancreTete: null,
            dernierPointage: null,
            spansRetenus: [],
            candidat: null,
            depuis: 0,
            bouche: false,
            boucheDepuis: 0,
            side: null,
            spans: [],
            ratios: []
        }));

        this._retryTimer = null;
        this._closed = false;
        this.colorSocket = null;
        this.colorImage = null;
        this.colorFrames = 0;
        this.colorBytes = 0;
        this._colorGen = 0;
        this._colorDelay = 1000;
        this._colorBusy = false;
    }

    /**
     * Le pont répond-il ?
     *
     * Une WebSocket ouverte ne suffit pas : le pont peut tourner sans
     * capteur et ne jamais rien émettre. On exige du trafic récent.
     */
    /**
     * Excuse au pont le temps pendant lequel la PAGE etait bloquee.
     *
     * « L'image s'est freeze puis j'ai eu le message pont absent. » Le gel
     * precede l'accusation, et il en est la cause : pendant un blocage du fil
     * principal, aucun message n'est traite, `lastMessageAt` vieillit, et la
     * boucle qui reprend lit un pont « absent » alors qu'il n'a jamais cesse
     * d'emettre. J'avais ecrit le contraire — que les messages s'accumulent
     * dans la socket et que l'horodatage se remet a jour des la reprise :
     * c'est vrai quand la boucle repart APRES la distribution des messages,
     * et l'ordre n'est pas garanti.
     *
     * Le temps du gel est donc rendu au pont, plutot que retenu contre lui.
     *
     * @param {number} ms - duree du blocage observee par la boucle
     */
    pardonnerGel(ms) {
        if (!(ms > 0)) return;
        this.lastMessageAt += ms;
    }

    /**
     * Ce que le pont coûte EN DEHORS de la boucle de rendu, en ms par seconde.
     *
     * La borne mesure son image entière à moins d'une milliseconde pendant que
     * l'image réelle prend soixante millisecondes : quatre-vingt-dix-neuf pour
     * cent du temps passe hors de la boucle, et il fallait pouvoir nommer ce
     * qui s'y trouve. Deux postes y vivent côté JavaScript, tous deux dans des
     * gestionnaires d'évenements que la boucle ne traverse jamais : la lecture
     * des messages du squelette, et le décodage de l'image couleur.
     *
     * Ce qui reste après ces deux-là n'est pas du JavaScript : c'est le
     * compositeur, la mise en page du DOM, ou le ramasse-miettes.
     *
     * CE QUE LE SECOND CHIFFRE N'EST PAS. Le décodage est mesuré de la demande
     * à la réponse, donc en temps d'attente, non en temps processeur : sur un
     * fil occupé il inclut la file. Un chiffre élevé dit « le décodage tarde »,
     * ce qui peut vouloir dire qu'il coûte cher OU que la machine est prise
     * ailleurs. Il départage mal les deux, et c'est honnête de le lire ainsi.
     * Le premier chiffre, lui, est bien du temps passé dans le gestionnaire.
     */
    coutHorsBoucle() {
        const maintenant = performance.now();
        if (!this._cumulDepuis) {
            // Premier appel : il ouvre la fenetre de mesure, il ne la ferme
            // pas. Sans cette amorce, `ecoule` restait nul a chaque appel et
            // le releve ne demarrait jamais.
            this._cumulDepuis = maintenant;
            return null;
        }
        const ecoule = maintenant - this._cumulDepuis;
        if (ecoule < 500) return this._dernierCout || null;

        const parSeconde = (cumul) => (cumul / ecoule) * 1000;
        this._dernierCout = {
            messages: parSeconde(this._cumulMessages),
            decodage: parSeconde(this._cumulDecodage)
        };
        this._cumulMessages = 0;
        this._cumulDecodage = 0;
        this._cumulDepuis = maintenant;
        return this._dernierCout;
    }

    get available() {
        // CE DÉLAI-CI DÉCIDE D'UN CHANGEMENT DE SOURCE : IL DOIT ÊTRE LONG.
        //
        // Descendu a six cents millisecondes, il rendait la borne instable :
        // « ça marque pont Kinect absent ; ça saute en fait. » Chaque trou du
        // pont faisait basculer la source sur souris et clavier, puis revenir
        // — un aller-retour visible, pire que le defaut qu'il corrigeait.
        //
        // Rendre la main au clavier n'a de sens que si le pont est VRAIMENT
        // parti. Un trou passager se traite autrement : en effaçant le corps
        // périmé (CORPS_PERIMES_MS), ce qui fait disparaître le squelette sans
        // toucher à la source ni afficher quoi que ce soit.
        //
        // Deux délais, deux rôles. Les avoir confondus m'a fait retirer la
        // péremption en la croyant redondante : elle ne l'était pas.
        return this.connected && performance.now() - this.lastMessageAt < BASCULE_SOURCE_MS;
    }

    /**
     * Abonnement au flux couleur du capteur.
     *
     * Sans lui, un joueur ne voit pas où il est : la borne n'affichait que
     * le retour de la webcam, muet en mode Kinect. « On ne voit rien sinon
     * de où on est. »
     *
     * Les deux pièges déjà payés dans le laboratoire sont évités ici :
     *
     *  - Le NOM D'HÔTE doit être le même que celui du flux squelette. Le
     *    pont déclare « http://localhost:<port>/ » et HttpListener compare
     *    l'en-tête Host au préfixe : une demande à 127.0.0.1 est refusée
     *    alors que le port répond.
     *
     *  - Une génération identifie l'abonnement courant. Fermer un socket
     *    déclenche son `onclose`, qui replanifie une ouverture : sans ce
     *    repère, une relance doublait les abonnements, puis quadruplait,
     *    chacun décodant ses propres images.
     *
     * Les images qui arrivent pendant qu'une autre se décode sont sautées :
     * `createImageBitmap` est asynchrone, et un décodage par image sur une
     * machine lente s'empile sans fin.
     */
    _connectColor() {
        if (this._closed || CONFIG.kinect?.feedback === false) return;
        clearTimeout(this._colorTimer);
        const moi = ++this._colorGen;

        if (this.colorSocket) {
            const vieux = this.colorSocket;
            this.colorSocket = null;
            vieux.onclose = null; vieux.onmessage = null; vieux.onopen = null;
            try { vieux.close(); } catch { /* déjà fermé */ }
        }

        let prise;
        try {
            prise = new WebSocket(`ws://${this.host}:${this.port}/color`);
        } catch {
            this._colorTimer = setTimeout(() => this._connectColor(), this._colorDelay);
            return;
        }
        this.colorSocket = prise;
        prise.binaryType = 'blob';

        prise.onopen = () => { if (moi === this._colorGen) this._colorDelay = 1000; };

        prise.onclose = () => {
            if (moi !== this._colorGen) return;
            this._colorDelay = Math.min((this._colorDelay || 1000) * 2, 30000);
            this._colorTimer = setTimeout(() => this._connectColor(), this._colorDelay);
        };

        prise.onerror = () => {};

        prise.onmessage = (event) => {
            if (moi !== this._colorGen || typeof event.data === 'string') return;
            this.colorFrames++;
            this.colorBytes = event.data.size;
            if (this._colorBusy) return;
            this._colorBusy = true;
            const tDecodage = performance.now();
            createImageBitmap(event.data).then((bitmap) => {
                this._cumulDecodage += performance.now() - tDecodage;
                if (moi !== this._colorGen) { bitmap.close(); return; }
                this.colorImage?.close?.();
                this.colorImage = bitmap;
            }).catch(() => {}).finally(() => { this._colorBusy = false; });
        };
    }

    connect() {
        this._closed = false;
        this._connectColor();
        try {
            this.socket = new WebSocket(`ws://${this.host}:${this.port}/`);
        } catch (error) {
            this._scheduleRetry();
            return;
        }

        this.socket.onopen = () => {
            this.connected = true;
            this._retryDelay = 0;      // une coupure future repart vite
            this._retryWarned = false;
            console.log('🦴 Pont Kinect connecté.');
        };

        this.socket.onmessage = (event) => {
            try {
                const tMessage = performance.now();
                const data = JSON.parse(event.data);
                this.bodies = Array.isArray(data.bodies) ? data.bodies : [];
                this._corpsRecusA = performance.now();
                this._cumulMessages += this._corpsRecusA - tMessage;
                this.lastMessageAt = performance.now();
                this.messageCount++;
            } catch (error) {
                // Un JSON cassé vient du pont, pas du réseau : le signaler
                // une fois, puis se taire pour ne pas noyer la console.
                if (!this._parseWarned) {
                    this._parseWarned = true;
                    console.warn('⚠️ Pont Kinect : message illisible.', error);
                }
            }
        };

        this.socket.onclose = () => {
            this.connected = false;
            this.bodies = [];
            this._scheduleRetry();
        };

        this.socket.onerror = () => { /* onclose suit toujours */ };
    }

    dispose() {
        this._closed = true;
        clearTimeout(this._retryTimer);
        clearTimeout(this._colorTimer);
        this._colorGen++;              // neutralise les événements en vol
        this.socket?.close();
        this.socket = null;
        this.colorSocket?.close();
        this.colorSocket = null;
        this.colorImage?.close?.();
        this.colorImage = null;
        this.connected = false;
    }

    _scheduleRetry() {
        if (this._closed) return;
        clearTimeout(this._retryTimer);

        // Le pont peut être lancé après la borne, donc on retente sans fin.
        // Mais retenter toutes les deux secondes quand il n'est pas là noie
        // la console sous des centaines d'échecs et masque les vrais
        // messages : l'attente double à chaque essai, jusqu'à trente
        // secondes. Un pont lancé en cours de route est toujours trouvé,
        // avec une demi-minute d'attente au pire.
        this._retryDelay = Math.min((this._retryDelay || 1000) * 2, 30000);

        if (!this._retryWarned) {
            this._retryWarned = true;
            console.log('🦴 Pont Kinect absent : nouvelles tentatives espacées.');
        }

        this._retryTimer = setTimeout(() => this.connect(), this._retryDelay);
    }

    // ==========================================================
    //  LECTURE
    // ==========================================================

    /**
     * Même signature et même forme de retour que `FallbackInput.sample`.
     * @returns {Array<object>} une entrée par place de joueur
     */
    sample(dt = 1 / 30) {
        // UN SQUELETTE QUI NE BOUGE PLUS N'EST PAS UN SQUELETTE.
        //
        // `this.bodies` ne change qu'à la réception d'un message. Si les
        // messages cessent un instant — pont occupé, machine saturée — rien ne
        // le signale et la page rejoue le dernier corps reçu : le squelette se
        // fige en place, tandis que l'image couleur, qui passe par une socket
        // séparée, continue d'arriver.
        //
        // Un squelette qui DISPARAÎT se voit et s'explique. Un squelette qui
        // ment, non. Et l'effacer ne change pas la source : rien ne clignote.
        if (this._corpsRecusA && this.bodies.length
            && performance.now() - this._corpsRecusA > CORPS_PERIMES_MS) {
            this.bodies = [];
        }

        const assigned = this._assignSlots();
        return assigned.map((body, index) =>
            this._buildDetection(body, this._buffers[index], dt));
    }

    /**
     * Garde chaque personne sur sa place d'une image à l'autre.
     *
     * La Kinect renvoie ses corps dans un ordre quelconque : sans cette
     * mémoire, deux joueurs échangeraient de camp dès qu'un troisième
     * passe dans le champ.
     */
    _assignSlots() {
        const tracked = new Map();
        for (const body of this.bodies) {
            if (body && body.id) tracked.set(body.id, body);
        }

        // Une place dont le corps a disparu se libère
        for (let i = 0; i < this._slots.length; i++) {
            if (this._slots[i] && !tracked.has(this._slots[i])) this._slots[i] = null;
        }

        // Les nouveaux venus prennent les places restées libres
        for (const id of tracked.keys()) {
            if (this._slots.includes(id)) continue;

            const free = this._slots.indexOf(null);
            if (free === -1) break;    // deux joueurs suffisent
            this._slots[free] = id;

            // Les filtres du visage gardent l'état du précédent occupant :
            // sans remise à zéro, le nouveau venu verrait son visage glisser
            // depuis la position de l'autre.
            this._buffers[free].faceFrame = newFaceFilters();
            this._buffers[free].poseFilters = [];
            this._buffers[free].side = null;
            this._buffers[free].candidat = null;
            this._buffers[free].depuis = 0;
            this._buffers[free].bouche = false;
            this._buffers[free].boucheDepuis = 0;
            this._buffers[free].ancreTete = null;
            this._buffers[free].dernierPointage = null;
            this._buffers[free].spansRetenus = [];
            this._buffers[free].spans = [];
            this._buffers[free].ratios = [];
        }

        return this._slots.map((id) => (id ? tracked.get(id) : null));
    }

    _buildDetection(body, buffer, dt) {
        if (!body) return { active: false };

        const joints = body.joints || {};

        /* --- POSE --- */
        const pose = buffer.pose;
        for (const point of pose) point.visibility = 0;

        for (const name of Object.keys(POSE_MAP)) {
            const joint = joints[name];
            if (!joint || joint.nx === undefined) continue;

            const index = POSE_MAP[name];
            const point = pose[index];

            // Le squelette passe par un filtre, comme le visage. Celui de
            // MediaPipe arrivait déjà lissé par la bibliothèque, ce qui
            // masquait l'absence de lissage ici ; celui de la Kinect est
            // brut et tremble de plusieurs pixels à l'arrêt.
            const filtre = buffer.poseFilters[index]
                || (buffer.poseFilters[index] = new Vec2Filter(POSE_SMOOTHING));
            const lisse = filtre.filter(this._nx(joint), joint.ny, dt);

            point.x = lisse.x;
            point.y = lisse.y;

            // Une articulation déduite plutôt que vue reste utilisable mais
            // ne doit pas passer pour une mesure.
            point.visibility = joint.inferred ? 0.5 : 1;
        }

        /* --- MAIN DE POINTAGE ---
           La main la plus haute. C'est le geste naturel devant une borne :
           on lève le bras vers l'écran, l'autre pend. Prendre toujours la
           droite obligerait les gauchers à se contorsionner. */
        const left = this._handOf(joints, 'Left', body.handLeft);
        const right = this._handOf(joints, 'Right', body.handRight);
        const choix = pickHigher(left, right, buffer, dt);
        const hand = choix.hand;

        const visage = this._faceOf(body, buffer, dt);

        // LES DEUX MAINS, POUR LE DIAGNOSTIC.
        //
        // « La Kinect ne reconnaît qu'une main ? » — non : le capteur suit
        // les deux, et c'est NOUS qui n'en gardons qu'une, celle qui tient le
        // curseur. Le choix est juste en jeu, où il n'y a qu'un pointeur par
        // joueur, mais il rendait l'autre main invisible au diagnostic, donc
        // impossible à vérifier.
        //
        // On ne synthétise pas vingt et un points pour chacune : trois
        // positions et l'état de fermeture suffisent à montrer ce que le
        // capteur voit, et c'est tout ce qu'on lui demande ici.
        const decrire = (main) => (main ? {
            x: 1 - main.tip.x, y: main.tip.y,
            paumeX: 1 - main.palm.x, paumeY: main.palm.y,
            poignetX: 1 - main.wrist.x, poignetY: main.wrist.y,
            fermee: Boolean(main.closed)
        } : null);
        const mains = {
            gauche: decrire(left),
            droite: decrire(right),
            suivie: choix.side
        };

        if (!hand) {
            // Squelette vu, mains hors champ : la pose et le visage restent
            // exploitables, le pointage non.
            //
            // Renvoyer le centre de l'écran, comme avant, y TÉLÉPORTAIT le
            // curseur — soit, pour qui joue bras écartés, un rond rouge qui
            // part se poser entre les deux mains dès que le capteur perd
            // l'une d'elles, puis revient. On garde la dernière position
            // connue : un curseur immobile se lit comme une perte de suivi,
            // un curseur qui saute se lit comme un défaut de visée.
            const dernier = buffer.dernierPointage;
            return {
                active: true,
                screenX: dernier ? dernier.x : 0.5,
                screenY: dernier ? dernier.y : 0.5,
                pointageFrais: false,
                pinch: false,
                mouthOpen: visage?.mouthOpen ?? false,
                pose,
                face: visage?.points ?? null,
                hand: null,
                mains
            };
        }

        /* --- MAIN (21 points imités) --- */
        const synth = buffer.hand;
        for (const point of synth) {
            point.x = hand.palm.x;
            point.y = hand.palm.y;
            point.visibility = 1;
        }

        setPoint(synth, 0, hand.wrist.x, hand.wrist.y);    // poignet
        setPoint(synth, 9, hand.palm.x, hand.palm.y);      // base du majeur
        setPoint(synth, 8, hand.tip.x, hand.tip.y);        // bout de l'index

        // Le pouce est posé d'après l'état que le capteur annonce, et non
        // d'après l'articulation du pouce : celle-ci est trop bruitée pour
        // franchir proprement le seuil de pincement, alors que l'état de
        // main est calculé par la Kinect sur l'image de profondeur.
        const span = Math.hypot(hand.tip.x - hand.wrist.x, hand.tip.y - hand.wrist.y) || 0.05;
        const spread = hand.closed ? span * 0.12 : span * 0.9;
        setPoint(synth, 4, hand.tip.x + spread, hand.tip.y + spread * 0.3);

        // Mémorisé pour que la perte de la main fige le curseur au lieu de
        // le renvoyer au centre.
        buffer.dernierPointage = { x: 1 - hand.tip.x, y: hand.tip.y };

        return {
            active: true,
            screenX: 1 - hand.tip.x,    // les landmarks sont en repère caméra,
            screenY: hand.tip.y,        // la position écran est miroitée
            pointageFrais: true,
            palmScreenX: 1 - hand.palm.x,
            palmScreenY: hand.palm.y,
            pinch: hand.closed,
            mouthOpen: visage?.mouthOpen ?? false,
            pose,
            mains,

            // null tant que le pont n'envoie pas la trame visage : un objet
            // vide ferait croire aux jeux qu'un visage est suivi.
            face: visage?.points ?? null,
            hand: synth
        };
    }

    /**
     * Reconstitue les quelques points de visage dont les jeux se servent.
     *
     * La Kinect livre cinq points — deux yeux, le nez, deux coins de bouche
     * — et des verdicts d'expression (oui / non / peut-être). On en déduit
     * les indices MediaPipe attendus, comme FallbackInput le fait depuis le
     * clavier : le repère local est bâti sur l'axe des yeux, de sorte que
     * front, menton et bouche basculent ensemble quand la tête penche.
     *
     * Ce n'est pas un maillage : de quoi lire une grimace, pas de quoi
     * plaquer un masque. Noisettes restera donc hors d'atteinte.
     *
     * @returns {{points: Array, mouthOpen: boolean}|null}
     */
    /**
     * MASQUE RETENU PAR LA PAGE, QUAND LE PONT N'ENVOIE PLUS RIEN.
     *
     * Le pont garde sa dernière trame 400 ms puis la jette. Or le moteur de
     * visage HD perd la figure bien plus longtemps : mesuré sur la borne,
     * QUARANTE-DEUX trous en cent secondes, LE PLUS LONG 2119 ms. Au-delà des
     * 400 ms, plus aucun point n'arrive et le masque disparaît en entier —
     * « les points verts du visage clignotent ».
     *
     * Rallonger la retenue du pont demanderait une recompilation pour un seul
     * nombre, et surtout elle ne distingue pas l'affichage du jeu. La page
     * garde donc elle-même le dernier masque, remorqué à la tête par le
     * squelette, qui lui reste suivi pendant ces trous.
     *
     * UN MASQUE RETENU NE VALIDE RIEN. La bouche est forcée fermée et la
     * trame marquée non fraîche : sans cela, deux secondes d'un « oui » périmé
     * feraient gober des noisettes qu'on n'a pas gobées et valideraient une
     * grimace qu'on ne fait plus. La continuité est pour l'œil, pas pour le
     * score.
     *
     * L'écart est recalculé depuis l'instantané et l'ancre, jamais cumulé
     * d'une image à l'autre : une addition répétée dériverait.
     */
    _visageRetenu(body, buffer, dt) {
        if (!buffer.faceSnap) return null;

        buffer.faceAge = (buffer.faceAge || 0) + dt;
        if (buffer.faceAge > RETENUE_VISAGE_S) {
            buffer.faceSnap = null;
            return null;
        }

        const tete = (body.joints || {}).head;
        const snap = buffer.faceSnap;
        let dx = 0;
        let dy = 0;
        if (tete && tete.nx !== undefined && snap.ancre) {
            const ex = this._nx(tete) - snap.ancre.x;
            const ey = tete.ny * Y_SQUARE - snap.ancre.y;
            if (Number.isFinite(ex) && Number.isFinite(ey)) { dx = ex; dy = ey; }
        }

        const points = buffer.face;
        for (let i = 0; i < points.length; i++) {
            points[i].visibility = snap.vus[i];
            if (!snap.vus[i]) continue;
            points[i].x = snap.x[i] + dx;
            points[i].y = snap.y[i] + dy / Y_SQUARE;
        }

        // LA BOUCHE SE FERME DANS L'INSTANTANÉ REJOUÉ.
        //
        // Annoncer `mouthOpen: false` ne suffisait pas, et l'épreuve l'a
        // montré : 194 relevés de bouche ouverte sur un masque retenu. Les
        // jeux ne lisent pas ce drapeau mais la GÉOMÉTRIE — Noisettes compare
        // l'écart des points 13 et 14 à la hauteur du visage. Un instantané
        // pris bouche ouverte la gardait donc ouverte deux secondes durant,
        // et faisait gober des noisettes qu'on n'avait pas gobées.
        //
        // Les deux points sont ramenés sur leur milieu : l'écart s'annule,
        // la bouche est fermée pour qui la mesure, et le masque reste à sa
        // place pour qui le regarde.
        const haut = points[13];
        const bas = points[14];
        if (haut && bas && haut.visibility && bas.visibility) {
            const mx = (haut.x + bas.x) / 2;
            const my = (haut.y + bas.y) / 2;
            haut.x = mx; haut.y = my;
            bas.x = mx; bas.y = my;
        }

        return { points, mouthOpen: false, frais: false };
    }

    _faceOf(body, buffer, dt) {
        const face = body.face;
        const eyeLeft = face?.points?.eyeLeft;
        const eyeRight = face?.points?.eyeRight;
        const nose = face?.points?.nose;
        if (!eyeLeft || !eyeRight || !nose) return this._visageRetenu(body, buffer, dt);

        // DEUXIÈME VERROU, CÔTÉ PAGE.
        //
        // Le pont filtre maintenant les points aberrants du moteur de visage,
        // (0,0) compris. Mais une borne tourne souvent avec un pont plus
        // ancien que la page — c'est le cas chaque fois qu'on recharge sans
        // recompiler — et un nez sur l'origine suffit à envoyer tout le masque
        // dans le coin de l'image. Le refus coûte trois comparaisons ; le
        // laisser passer coûte un masque faux, que rien en aval ne rattrape.
        if (!valide(nose) || !valide(eyeLeft) || !valide(eyeRight)) {
            return this._visageRetenu(body, buffer, dt);
        }

        const points = buffer.face;
        for (const point of points) point.visibility = 0;

        // Repère local : origine au nez, axe X le long des yeux. Sa longueur
        // donne l'échelle du visage, ce qui évite toute constante en pixels.
        //
        // Le calcul se fait en unités carrées. Les coordonnées normalisées
        // ne le sont pas : x rapporte à 1920 pixels et y à 1080, de sorte
        // qu'une inclinaison de tête y paraît 1,78 fois plus forte qu'elle
        // n'est. Tourner le repère dans cet espace faisait pencher le visage
        // bien au-delà du réel.
        const lx = this._nx(eyeLeft) - this._nx(eyeRight);
        const ly = (eyeLeft.ny - eyeRight.ny) * Y_SQUARE;
        const brut = Math.hypot(lx, ly) || 0.06;

        // LE VISAGE MAINTENU DOIT SUIVRE LA TÊTE.
        //
        // Le moteur de visage de la Kinect décroche souvent — un cinquième
        // des images sur la borne. Le pont garde alors la dernière trame
        // connue pendant quatre cents millisecondes, et la marque « pas
        // fraîche ». Figés, ces points restent en place pendant que la tête
        // bouge, puis rattrapent d'un coup au retour de la trame : le
        // masque saute et revient plusieurs fois par seconde.
        //
        // L'articulation « tête » du squelette, elle, est toujours à jour.
        // On s'en sert comme remorque : pendant un maintien, le visage est
        // décalé du déplacement de la tête depuis le début du maintien. Il
        // ne sait plus tourner ni grimacer, mais il reste collé au visage,
        // ce qui est tout ce qu'on lui demande le temps d'une fraction de
        // seconde.
        const tete = (body.joints || {}).head;
        const teteX = tete && tete.nx !== undefined ? this._nx(tete) : null;
        const teteY = tete && tete.nx !== undefined ? tete.ny * Y_SQUARE : null;

        let viseX = this._nx(nose);
        let viseY = nose.ny * Y_SQUARE;

        if (face.fresh === false) {
            if (buffer.ancreTete && teteX !== null) {
                viseX += teteX - buffer.ancreTete.x;
                viseY += teteY - buffer.ancreTete.y;
            }
        } else if (teteX !== null) {
            buffer.ancreTete = { x: teteX, y: teteY };
        }

        // Lissage du repère, pas des points : voir newFaceFilters.
        const f = buffer.faceFrame;
        const cx = f.cx.filter(viseX, dt);
        const cy = f.cy.filter(viseY, dt);

        // L'ÉCHELLE NE VIENT PAS DU VISAGE.
        //
        // Le masque tire toute sa taille de la distance front-menton, donc
        // de cette échelle. La prendre sur l'écart des yeux la rendait
        // tributaire de l'expression : le capteur paraît réévaluer cet écart
        // quand la mâchoire tombe, et le masque changeait de taille à chaque
        // bouche ouverte. Une médiane ne suffit pas — un joueur peut tenir
        // la bouche ouverte plusieurs secondes, et la médiane finit par
        // suivre.
        //
        // On la prend donc sur le SQUELETTE, tête-cou, qu'aucune grimace ne
        // touche. Reste à la convertir en largeur de visage : le rapport
        // entre les deux est propre à la personne, et sa médiane sur dix
        // secondes s'en tient au visage neutre, qui domine forcément. Le
        // résultat suit un rapprochement sans retard, puisque la distance
        // tête-cou, elle, est immédiate.
        const mesure = this._headNeck(body.joints || {});
        const hn = mesure ? f.headNeck.filter(mesure, dt) : null;
        // L'ÉCHELLE NE DOIT PAS POUVOIR S'EMBALLER.
        //
        // Tout ce que le masque place autour du nez est multiplié par elle.
        // Une seule image où l'articulation tête ou cou est mal vue suffit
        // donc à envoyer le front, les joues et les sourcils dans le coin de
        // l'image, puis à les ramener : sur la borne, « les points de la
        // bouche restent à la bonne place » — ils viennent du capteur, eux —
        // « les autres se retrouvent dans le coin supérieur gauche et
        // reviennent très vite ».
        //
        // Un visage ne double pas de taille d'une image à l'autre : une
        // valeur qui s'écarte trop de la médiane récente est une erreur de
        // suivi, pas un rapprochement. On la ramène dans la bande plausible
        // au lieu de la laisser traverser le filtre, qu'un pic franchit
        // presque intact.
        let voulu = hn ? mediane(buffer.ratios, brut / hn, RATIO_WINDOW) * hn
                       : mediane(buffer.spans, brut, SPAN_WINDOW);

        // La médiane se lit SANS y verser la valeur à juger : `mediane`
        // enregistre ce qu'on lui donne, et le pic polluerait sa propre
        // référence. On range ensuite la valeur retenue, jamais la brute,
        // pour qu'une rafale d'erreurs ne déplace pas la bande.
        if (buffer.spansRetenus.length >= SPAN_GARDE_MIN) {
            const reference = medianeDe(buffer.spansRetenus);
            voulu = Math.min(Math.max(voulu, reference / SPAN_GARDE_FACTEUR),
                             reference * SPAN_GARDE_FACTEUR);
        }
        buffer.spansRetenus.push(voulu);
        if (buffer.spansRetenus.length > SPAN_GARDE_WINDOW) buffer.spansRetenus.shift();

        const span = f.span.filter(voulu, dt);

        // Le cosinus et le sinus lissés séparément ne forment plus un
        // vecteur unitaire : on le renormalise.
        const fc = f.cos.filter(lx / brut, dt);
        const fs = f.sin.filter(ly / brut, dt);
        const norme = Math.hypot(fc, fs) || 1;
        const cos = fc / norme;
        const sin = fs / norme;

        // (u, v) exprimés en largeurs d'yeux, tournés selon l'axe, puis
        // rendus à la convention normalisée de MediaPipe.
        const place = (index, u, v) => {
            const point = points[index];
            point.x = cx + (u * cos - v * sin) * span;
            point.y = (cy + (u * sin + v * cos) * span) / Y_SQUARE;
            point.visibility = 1;
        };

        const dit = (clef) => face[clef] === 'yes' || face[clef] === 'maybe';

        place(1, 0, 0);          // bout du nez
        place(10, 0, -2.0);      // haut du front
        place(152, 0, 2.0);      // menton

        // Yeux : la Kinect nomme « gauche » l'œil gauche de la personne,
        // comme MediaPipe, donc 386/374 lui reviennent et 159/145 à l'autre.
        const gapLeft = dit('leftEyeClosed') ? 0.04 : 0.3;
        const gapRight = dit('rightEyeClosed') ? 0.04 : 0.3;
        place(386, 1, -0.55 - gapLeft / 2);
        place(374, 1, -0.55 + gapLeft / 2);
        place(159, -1, -0.55 - gapRight / 2);
        place(145, -1, -0.55 + gapRight / 2);

        // Joues : non mesurées, mais le masque y lit sa largeur. Sans
        // elles, les deux indices restaient au centre de l'image et la
        // largeur valait zéro.
        place(234, -1.45, 0.1);
        place(454, 1.45, 0.1);

        // Sourcils, qu'aucun capteur ne mesure ici : posés au-dessus des
        // yeux pour que les jeux qui les lisent trouvent une valeur plausible.
        place(105, -1, -1.05);
        place(334, 1, -1.05);

        // Bouche : les coins viennent du capteur quand il les donne, sinon
        // d'un écartement déduit du sourire.
        const cornerLeft = face.points.mouthCornerLeft;
        const cornerRight = face.points.mouthCornerRight;
        const happy = dit('happy');

        // Les coins échappaient au contrôle appliqué au nez et aux yeux. Un
        // coin sur l'origine posait donc un point dans l'angle de l'image, et
        // Grimaces, qui mesure le sourire par l'écart entre les deux coins,
        // validait un sourire permanent. L'écartement déduit prend le relais,
        // comme lorsque le capteur ne donne pas les coins du tout.
        if (cornerLeft && cornerRight && valide(cornerLeft) && valide(cornerRight)) {
            setPoint(points, 291, this._nx(cornerLeft), cornerLeft.ny);
            setPoint(points, 61, this._nx(cornerRight), cornerRight.ny);
        } else {
            const width = happy ? 1.05 : 0.8;
            place(291, width, 0.85);
            place(61, -width, 0.85);
        }

        // L'écart doit dépasser 0,24 fois la hauteur du visage, seuil que
        // Grimaces exige pour valider la bouche ouverte. La hauteur valant
        // quatre écarts d'yeux, 0,9 n'en donnait que 0,225 : la grimace
        // était inatteignable. 1,3 laisse une marge franche.
        // LE VERDICT DE BOUCHE VACILLE, IL FAUT LE TENIR.
        //
        // La Kinect ne mesure pas l'écartement des lèvres : elle répond oui,
        // non, peut-être ou inconnu, et son avis change d'une image à l'autre
        // autour du seuil. Les jeux, eux, lisent une GÉOMÉTRIE — Noisettes
        // compare l'écart des points 13 et 14 à la hauteur du visage — et ce
        // sont ces points que nous posons d'après le verdict. Un avis qui
        // papillonne devient donc une bouche qui s'ouvre et se ferme toute
        // seule : « le mange-noisette a du mal à voir la bouche ouverte et la
        // bouche fermée ».
        //
        // Deux délais, volontairement inégaux. L'ouverture doit rester vive,
        // puisque c'est le geste de jeu ; la fermeture peut attendre un peu
        // plus, car c'est elle qui coupe une bouche ouverte à tort.
        // UN COMPTEUR QUI S'ACCUMULE ET DÉCROÎT, PAS UNE SÉRIE CONTINUE.
        //
        // Trois pièges se sont succédé ici, et chacun s'est vu à la mesure.
        //
        // « Peut-être » traité comme un oui — ce qu'il est ailleurs, pour les
        // grimaces, et à juste titre : une grimace hésitante reste une
        // grimace. Mais ici le verdict pose une GÉOMÉTRIE que les jeux
        // mesurent, et chaque hésitation ouvrait la bouche.
        //
        // Puis « peut-être » remettant le compteur à zéro : il effaçait alors
        // tout progrès vers la fermeture. Le pont envoyait pourtant « non »
        // une image sur deux, et la bouche restait ouverte 394 images sur 400.
        //
        // Enfin une série CONTINUE d'avis concordants, qu'un seul avis
        // contraire suffisait à rompre — or le capteur en intercale sans
        // cesse. Le compteur monte donc sur chaque avis franc qui contredit
        // l'état, décroît sur chaque avis qui le confirme, et ne bouge pas sur
        // un « peut-être ». Le bruit s'annule, un vrai changement l'emporte.
        const avis = face.mouthOpen;
        if (avis === 'yes' || avis === 'no') {
            const voulu = avis === 'yes';
            if (voulu !== buffer.bouche) {
                buffer.boucheDepuis += dt;
                if (buffer.boucheDepuis >= (voulu ? MOUTH_OPEN_DELAY : MOUTH_CLOSE_DELAY)) {
                    buffer.bouche = voulu;
                    buffer.boucheDepuis = 0;
                }
            } else {
                buffer.boucheDepuis = Math.max(0, buffer.boucheDepuis - dt);
            }
        }

        const mouthOpen = buffer.bouche;
        const gap = mouthOpen ? 1.3 : 0.06;
        place(13, 0, 0.85 - gap / 2);
        place(14, 0, 0.85 + gap / 2);

        // INSTANTANÉ, POUR TENIR PENDANT LE PROCHAIN TROU.
        //
        // On copie les coordonnées plutôt que de garder la référence : les
        // points sont un tampon réutilisé à chaque image, donc une référence
        // ne garderait rien du tout. L'ancre est la position de la tête à cet
        // instant ; c'est d'elle que se mesurera l'écart du remorquage.
        let snap = buffer.faceSnap;
        if (!snap || snap.x.length !== points.length) {
            snap = {
                x: new Float32Array(points.length),
                y: new Float32Array(points.length),
                vus: new Uint8Array(points.length),
                ancre: null
            };
        }
        for (let i = 0; i < points.length; i++) {
            snap.x[i] = points[i].x;
            snap.y[i] = points[i].y;
            snap.vus[i] = points[i].visibility ? 1 : 0;
        }
        snap.ancre = teteX !== null
            ? { x: teteX, y: teteY } : null;
        buffer.faceSnap = snap;
        buffer.faceAge = 0;

        return { points, mouthOpen };
    }

    /**
     * Distance tête-cou, en unités carrées, ou null.
     *
     * Sert d'étalon d'échelle au visage : elle varie avec l'éloignement et
     * avec rien d'autre. Le cou manquant, on se rabat sur spineShoulder,
     * qui en est voisin.
     */
    _headNeck(joints) {
        const head = joints.head;
        const base = joints.neck || joints.spineShoulder;
        if (!head || !base || head.nx === undefined || base.nx === undefined) return null;

        const dx = head.nx - base.nx;
        const dy = (head.ny - base.ny) * Y_SQUARE;
        const d = Math.hypot(dx, dy);

        // Sous ce seuil la mesure n'est que du bruit : mieux vaut l'écarter
        // que de bâtir une échelle dessus.
        return d > 0.004 ? d : null;
    }

    /** Abscisse d'une articulation, inversée ou non selon le réglage. */
    _nx(joint) {
        return this.mirror ? 1 - joint.nx : joint.nx;
    }

    _handOf(joints, side, state) {
        const tip = joints[`handTip${side}`];
        const palm = joints[`hand${side}`];
        const wrist = joints[`wrist${side}`];

        if (!palm || palm.nx === undefined) return null;

        const point = (joint, fallback) =>
            joint && joint.nx !== undefined ? { x: this._nx(joint), y: joint.ny } : fallback;

        const palmPoint = { x: this._nx(palm), y: palm.ny };
        return {
            palm: palmPoint,
            tip: point(tip, palmPoint),
            wrist: point(wrist, palmPoint),

            // L'état est retenu quelle que soit la confiance annoncée. Le
            // pont la filtrait, et comme la Kinect ne l'annonce haute que
            // dans de bonnes conditions, la main ne se fermait presque
            // jamais. L'hystérésis en aval absorbe le tremblement.
            closed: state === 'closed'
        };
    }
}

/** La main la plus haute à l'écran, c'est-à-dire de plus petite ordonnée. */
/**
 * Choisit la main qui pointe, avec hystérésis.
 *
 * Prendre simplement la plus haute faisait sauter le pointeur d'une main à
 * l'autre dès qu'elles passaient à hauteur voisine : le tremblement du
 * capteur suffit alors à faire basculer le choix plusieurs fois par
 * seconde, et le curseur traverse l'écran à chaque fois. La main en cours
 * garde donc la main tant que l'autre ne la dépasse pas nettement.
 *
 * @param {string|null} current - le côté retenu à l'image précédente
 * @returns {{hand: object|null, side: string|null}}
 */
/**
 * Choix de la main de pointage, avec DEUX hystérésis.
 *
 * L'avance en hauteur ne suffit pas. Deux mains levées à la même hauteur
 * — « haut les mains », le geste le plus naturel devant une borne — se
 * tiennent à quelques pixels l'une de l'autre, et le moindre tremblement
 * du capteur fait franchir la marge dans un sens puis dans l'autre. Le
 * pointage alternait alors d'une image à l'autre, et le lissage, qui ne
 * peut pas suivre un va-et-vient à soixante hertz, se posait ENTRE les
 * deux mains : l'œil y voyait deux curseurs, « un au tiers et l'autre aux
 * deux tiers de la ligne entre les deux mains ».
 *
 * Le prétendant doit donc aussi tenir son avance un quart de seconde. Un
 * geste voulu la tient sans effort ; un tremblement, jamais.
 */
function pickHigher(a, b, etat, dt) {
    const fige = (side, hand) => {
        etat.side = side; etat.candidat = null; etat.depuis = 0;
        return { hand, side };
    };

    // UNE MAIN QUI DISPARAÎT NE CÈDE PAS LE POINTAGE SUR-LE-CHAMP.
    //
    // Le pont omet les articulations non suivies : une main qui passe
    // derrière le corps disparaît réellement du message, parfois pour trois
    // images. Céder aussitôt faisait sauter le curseur à l'autre bout de
    // l'écran, puis la marge protégeant désormais cette autre main, il
    // fallait un quart de seconde pour revenir — un aller-retour à chaque
    // décrochage.
    //
    // Pendant le délai de grâce on ne rend AUCUNE main : la source gèle
    // alors le curseur sur sa dernière position, ce qui se lit comme une
    // perte de suivi et non comme un défaut de visée. Passé ce délai,
    // l'autre main prend le relais pour de bon.
    const presente = a || b;
    if (!a || !b) {
        const perdue = etat.side === (a ? 'right' : 'left');
        if (presente && perdue) {
            etat.depuis += dt;
            if (etat.depuis < HAND_SWITCH_DELAY) return { hand: null, side: etat.side };
        }
        return fige(presente ? (a ? 'left' : 'right') : null, presente);
    }

    // LA MARGE PROTÈGE LA MAIN EN PLACE, elle ne la pénalise pas.
    //
    // Le signe était inversé : quand la gauche pointait, il lui fallait
    // être TROIS POUR CENT PLUS HAUTE que la droite pour garder le
    // pointage. À hauteurs égales — « haut les mains » — la condition
    // échouait, la droite prenait la main, et la marge, qui change de signe
    // avec le camp, la lui reprenait aussitôt. Le pointage basculait à
    // CHAQUE IMAGE, par construction et non par tremblement.
    //
    // Désormais la main en place conserve le pointage même en se laissant
    // descendre de trois pour cent ; le prétendant doit la dépasser d'autant.
    const marge = etat.side === 'left' ? HAND_SWITCH_MARGIN
        : etat.side === 'right' ? -HAND_SWITCH_MARGIN : 0;
    const voulu = a.tip.y <= b.tip.y + marge ? 'left' : 'right';

    if (!etat.side) return fige(voulu, voulu === 'left' ? a : b);

    if (voulu === etat.side) {
        etat.candidat = null;
        etat.depuis = 0;
    } else {
        // Une candidature interrompue repart de zéro : seule une avance
        // CONTINUE vaut décision.
        if (etat.candidat !== voulu) { etat.candidat = voulu; etat.depuis = 0; }
        etat.depuis += dt;
        if (etat.depuis >= HAND_SWITCH_DELAY) {
            return fige(voulu, voulu === 'left' ? a : b);
        }
    }

    return { hand: etat.side === 'left' ? a : b, side: etat.side };
}

function makePoints(count) {
    return Array.from({ length: count }, () => ({ x: 0.5, y: 0.5, z: 0, visibility: 0 }));
}

function setPoint(points, index, x, y) {
    const point = points[index];
    point.x = x;
    point.y = y;
    point.visibility = 1;
}
