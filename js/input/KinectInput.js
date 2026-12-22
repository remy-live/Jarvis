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

        /** Associe un identifiant de corps Kinect à une place de joueur. */
        this._slots = [null, null];

        // Tampons réutilisés : à 30 Hz, allouer deux squelettes par image
        // ferait travailler le ramasse-miettes pour rien.
        this._buffers = [0, 1].map(() => ({
            pose: makePoints(POSE_POINTS),
            hand: makePoints(HAND_POINTS),
            face: makePoints(FACE_POINTS)
        }));

        this._retryTimer = null;
        this._closed = false;
    }

    /**
     * Le pont répond-il ?
     *
     * Une WebSocket ouverte ne suffit pas : le pont peut tourner sans
     * capteur et ne jamais rien émettre. On exige du trafic récent.
     */
    get available() {
        return this.connected && performance.now() - this.lastMessageAt < 2000;
    }

    connect() {
        this._closed = false;
        try {
            this.socket = new WebSocket(`ws://localhost:${this.port}/`);
        } catch (error) {
            this._scheduleRetry();
            return;
        }

        this.socket.onopen = () => {
            this.connected = true;
            console.log('🦴 Pont Kinect connecté.');
        };

        this.socket.onmessage = (event) => {
            try {
                const data = JSON.parse(event.data);
                this.bodies = Array.isArray(data.bodies) ? data.bodies : [];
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
        this.socket?.close();
        this.socket = null;
        this.connected = false;
    }

    _scheduleRetry() {
        if (this._closed) return;
        clearTimeout(this._retryTimer);

        // Le pont peut être lancé après la borne : on retente sans fin,
        // mais sans marteler.
        this._retryTimer = setTimeout(() => this.connect(), 2000);
    }

    // ==========================================================
    //  LECTURE
    // ==========================================================

    /**
     * Même signature et même forme de retour que `FallbackInput.sample`.
     * @returns {Array<object>} une entrée par place de joueur
     */
    sample() {
        const assigned = this._assignSlots();
        return assigned.map((body, index) => this._buildDetection(body, this._buffers[index]));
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
        }

        return this._slots.map((id) => (id ? tracked.get(id) : null));
    }

    _buildDetection(body, buffer) {
        if (!body) return { active: false };

        const joints = body.joints || {};

        /* --- POSE --- */
        const pose = buffer.pose;
        for (const point of pose) point.visibility = 0;

        for (const name of Object.keys(POSE_MAP)) {
            const joint = joints[name];
            if (!joint || joint.nx === undefined) continue;

            const point = pose[POSE_MAP[name]];
            point.x = this._nx(joint);
            point.y = joint.ny;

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
        const hand = pickHigher(left, right);

        const visage = this._faceOf(body, buffer);

        if (!hand) {
            // Squelette vu, mains hors champ : la pose et le visage restent
            // exploitables, le pointage non.
            return {
                active: true,
                screenX: 0.5, screenY: 0.5,
                pinch: false,
                mouthOpen: visage?.mouthOpen ?? false,
                pose,
                face: visage?.points ?? null,
                hand: null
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

        return {
            active: true,
            screenX: 1 - hand.tip.x,    // les landmarks sont en repère caméra,
            screenY: hand.tip.y,        // la position écran est miroitée
            palmScreenX: 1 - hand.palm.x,
            palmScreenY: hand.palm.y,
            pinch: hand.closed,
            mouthOpen: visage?.mouthOpen ?? false,
            pose,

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
    _faceOf(body, buffer) {
        const face = body.face;
        const eyeLeft = face?.points?.eyeLeft;
        const eyeRight = face?.points?.eyeRight;
        const nose = face?.points?.nose;
        if (!eyeLeft || !eyeRight || !nose) return null;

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
        const cx = this._nx(nose);
        const cy = nose.ny * Y_SQUARE;

        const lx = this._nx(eyeLeft) - this._nx(eyeRight);
        const ly = (eyeLeft.ny - eyeRight.ny) * Y_SQUARE;
        const span = Math.hypot(lx, ly) || 0.06;
        const cos = lx / span;
        const sin = ly / span;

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

        // Sourcils, qu'aucun capteur ne mesure ici : posés au-dessus des
        // yeux pour que les jeux qui les lisent trouvent une valeur plausible.
        place(105, -1, -1.05);
        place(334, 1, -1.05);

        // Bouche : les coins viennent du capteur quand il les donne, sinon
        // d'un écartement déduit du sourire.
        const cornerLeft = face.points.mouthCornerLeft;
        const cornerRight = face.points.mouthCornerRight;
        const happy = dit('happy');

        if (cornerLeft && cornerRight) {
            setPoint(points, 291, this._nx(cornerLeft), cornerLeft.ny);
            setPoint(points, 61, this._nx(cornerRight), cornerRight.ny);
        } else {
            const width = happy ? 1.05 : 0.8;
            place(291, width, 0.85);
            place(61, -width, 0.85);
        }

        const mouthOpen = dit('mouthOpen');
        const gap = mouthOpen ? 0.9 : 0.06;
        place(13, 0, 0.85 - gap / 2);
        place(14, 0, 0.85 + gap / 2);

        return { points, mouthOpen };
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
function pickHigher(a, b) {
    if (!a) return b;
    if (!b) return a;
    return a.tip.y <= b.tip.y ? a : b;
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
