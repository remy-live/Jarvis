import * as THREE from 'three';
import { CONFIG } from './Config.js';
import { Registry } from './GameRegistry.js';
import { AudioManager } from './AudioManager.js';
import { Stats } from './Stats.js';
import { Quality } from './Quality.js';
import { CursorController } from '../input/CursorController.js';
import { CaptureStudio } from '../capture/CaptureStudio.js';
import { Header } from '../ui/Header.js';
import { DebugPanel } from '../ui/DebugPanel.js';

/**
 * MOTEUR
 *
 * Orchestrateur : il tient la boucle, charge les scènes et fait dialoguer
 * les sous-systèmes (entrées, affichage, capture, audio, interface).
 * Toute logique spécialisée vit dans son propre module.
 */
export class Engine {
    /**
     * @param {import('./Display.js').Display} display
     * @param {import('../input/InputSystem.js').InputSystem} inputs
     */
    constructor(display, inputs) {
        this.display = display;
        this.inputs = inputs;
        this.registry = Registry;

        /** Budget d'image par phase, en millisecondes (moyenne glissante). */
        this.profil = {};

        this.isRunning = false;
        this.currentState = null;
        this.config = { playerCount: 1 };

        this.clock = new THREE.Clock();
        this.audio = new AudioManager();
        this.stats = new Stats(this);

        // Mesure la machine et ajuste ce qui coûte, sans toucher aux jeux
        this.quality = new Quality(inputs);

        this.cursor = new CursorController({
            getPlayers: () => this.inputs.players,
            // Le joueur 1 en mode souris a déjà un pointeur système ; le
            // joueur 2 (au clavier), lui, a bien besoin du curseur virtuel.
            // Le curseur virtuel est inutile quand le joueur 0 EST la souris
            // du système : le doubler déclencherait des clics dès qu'on
            // s'arrête. Mais ce n'était vrai que du mode « fallback ». Écrit
            // « différent de vision », ce test écartait aussi le mode KINECT,
            // où le joueur 0 est une main : le curseur était masqué, rien
            // n'était survolé, et le menu devenait injouable sans clavier —
            // « il faudrait pouvoir sélectionner les jeux avec la main ».
            isNativePointer: (id) => id === 0 && this.inputs.mode === 'fallback',
            onSound: (type) => this.playSound(type)
        });

        this.header = new Header(this);
        this.capture = new CaptureStudio(this);
        this.debug = new DebugPanel(this);

        this._onKeyDown = (event) => this._handleKey(event);
        window.addEventListener('keydown', this._onKeyDown);

        // Retour d'onglet : on absorbe le delta accumulé au lieu de dériver
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) this.clock.getDelta();
        });
    }

    /** Raccourcis clavier globaux. */
    _handleKey(event) {
        if (event.repeat) return;

        switch (event.key.toLowerCase()) {
            case 'm':
            case 'escape':
                if (!this.currentState?.isMenu) this.loadGame(MENU_ID);
                break;
            case 'c': this.capture.photo(); break;
            case 'r': this.capture.toggleRecording(); break;
            case 'g': this.capture.openGallery(); break;
            case 'f': this.stats.toggle(); break;
            // `D` est déjà pris : il penche la tête en mode souris.
            case 'i': this.debug.toggle(); break;

            // Retourne le squelette Kinect horizontalement, en direct.
            // L'équivalence des repères entre la Kinect et MediaPipe se
            // vérifie à l'œil sur la borne, pas sur le papier.
            case 'k': this.inputs.toggleKinectMirror(); break;

            // ÉTEINDRE LE FOND, POUR SAVOIR CE QU'IL COÛTE.
            //
            // Le réglage automatique a essayé de rétrécir le canevas du
            // retour caméra et a conclu « le goulot est ailleurs ». Cela
            // innocente le DESSIN dans ce canevas, pas la COMPOSITION du
            // calque : une surface étirée sur tout l'écran coûte au
            // compositeur la même chose quelle que soit la définition de sa
            // source. Les deux ne se départagent qu'en retirant le calque.
            case 'o': this.inputs.toggleFond(); break;

            default: break;
        }
    }

    /** Le DOM cliquable a changé : le curseur doit remesurer. */
    invalidateInteractives() {
        this.cursor.invalidate();
    }

    /**
     * Un nouvel écran vient d'apparaître sous le doigt.
     *
     * Le curseur reste inerte le temps que le joueur voie ce qui s'affiche :
     * valider à sa place, ce serait décider pour lui.
     */
    screenChanged() {
        this.cursor.invalidate();
        this.cursor.disarm();
    }

    // ==========================================================
    //  CYCLE DE VIE DES JEUX
    // ==========================================================

    start() {
        if (this.isRunning) return;
        this.isRunning = true;
        this.clock.getDelta();
        requestAnimationFrame((t) => this.loop(t));
    }

    stop() {
        this.isRunning = false;
    }

    /**
     * Charge un jeu par son identifiant ou par sa classe.
     * En cas d'échec, on retombe toujours sur le menu plutôt que sur un
     * écran noir.
     */
    loadGame(identifier) {
        this._exitCurrentState();
        this.display.reset();

        const GameClass = this._resolveGameClass(identifier);
        if (!GameClass) {
            console.error('⚠️ Jeu introuvable :', identifier);
            if (identifier !== MENU_ID) this.loadGame(MENU_ID);
            return;
        }

        // Un jeu solo n'a pas besoin que l'IA cherche deux personnes :
        // c'est presque deux fois moins de calcul par analyse.
        this.inputs.setPlayerCount(GameClass.meta?.players ?? 2);

        try {
            const state = new GameClass(this);
            this.currentState = state;

            this.header.setMode(state.isMenu === true);
            state.enter?.();
            this.screenChanged();

            console.log(`✅ ENGINE: jeu démarré → ${GameClass.name}`);
        } catch (error) {
            console.error('❌ CRASH ENGINE:', error);
            this.currentState = null;
            if (identifier !== MENU_ID) this.loadGame(MENU_ID);
        }
    }

    _exitCurrentState() {
        if (!this.currentState) return;
        try {
            this.currentState.exit?.();
        } catch (error) {
            console.error('❌ Erreur pendant la sortie du jeu :', error);
        }
        this.currentState = null;
    }

    _resolveGameClass(identifier) {
        const candidate = typeof identifier === 'string' ? this.registry.get(identifier) : identifier;
        if (!candidate) return null;
        return candidate.class || candidate;
    }

    // ==========================================================
    //  SON
    // ==========================================================

    /** Bips d'interface générés à la volée : aucun fichier son requis. */
    playSound(type) {
        if (this.header?.isMuted) return;

        try {
            if (!this.audioCtx) {
                const Ctx = window.AudioContext || window.webkitAudioContext;
                if (!Ctx) return;
                this.audioCtx = new Ctx();
            }
            if (this.audioCtx.state === 'suspended') this.audioCtx.resume();

            const osc = this.audioCtx.createOscillator();
            const gain = this.audioCtx.createGain();
            osc.connect(gain);
            gain.connect(this.audioCtx.destination);

            const now = this.audioCtx.currentTime;
            const preset = type === 'select' ? BEEPS.select : BEEPS.hover;

            osc.type = preset.wave;
            osc.frequency.setValueAtTime(preset.frequency, now);
            gain.gain.setValueAtTime(preset.gain, now);
            gain.gain.exponentialRampToValueAtTime(0.0001, now + preset.duration);
            osc.start(now);
            osc.stop(now + preset.duration);
        } catch (error) {
            console.warn("🔇 Bip d'interface impossible :", error);
        }
    }

    toggleAudio(isMuted) {
        this.audio.setMuted(isMuted);
    }

    // ==========================================================
    //  BOUCLE PRINCIPALE
    // ==========================================================

    /**
     * Moyenne glissante d'une phase, en millisecondes.
     *
     * Glissante et non cumulée : ce qu'on cherche est le coût d'UNE image
     * telle qu'elle se présente maintenant, pas une somme depuis le
     * démarrage, et une moyenne lisse les à-coups d'une image isolée sans
     * masquer une dérive.
     */
    _mesurerPhase(nom, ms) {
        const avant = this.profil[nom] || 0;
        this.profil[nom] = avant ? avant * 0.9 + ms * 0.1 : ms;
        if (ms > (this.profil[`${nom}Pire`] || 0)) this.profil[`${nom}Pire`] = ms;
    }

    loop(timestamp) {
        if (!this.isRunning) return;
        requestAnimationFrame((t) => this.loop(t));

        // Onglet caché : ni rendu, ni inférence, ni batterie consommée
        if (document.hidden) return;

        const dt = Math.min(this.clock.getDelta(), CONFIG.engine.maxDelta);

        // LE VRAI INTERVALLE, QUE `dt` NE DIT PAS.
        //
        // `dt` est plafonné a `maxDelta`, soit 1/20 de seconde : c'est
        // indispensable a la logique des jeux, qu'un a-coup ne doit pas faire
        // sauter. Mais toute mesure de cadence fondee dessus ment des que les
        // images passent sous ce plafond — `images / somme(dt)` vaut alors
        // exactement 20, que la borne tourne a 15, a 10 ou a 5. C'est ce qui
        // s'est produit : deux rapports de suite annoncant « 20 i/s » et
        // « 50,0 ms » au dixieme pres, chiffres bien trop ronds pour une
        // saturation reelle.
        //
        // L'horodatage de `requestAnimationFrame`, lui, n'est plafonne par
        // rien.
        const reel = this._dernierHorodatage ? timestamp - this._dernierHorodatage : 0;
        this._dernierHorodatage = timestamp;
        if (reel > 0 && reel < 2000) this._mesurerPhase('reel', reel);

        // UN GEL DE LA PAGE N'EST PAS UNE PANNE DU PONT.
        //
        // « L'image s'est freeze puis j'ai eu le message pont absent. »
        // Pendant un blocage du fil principal, aucun message n'est traite : le
        // pont parait muet alors qu'il emet toujours. On lui rend ce temps-la.
        // Au-dela d'une demi-seconde, ce n'est plus un a-coup mais un gel.
        if (reel > 500) this.inputs.kinect?.pardonnerGel?.(reel);

        // CHRONOMÈTRE PAR PHASE.
        //
        // « Avec mon mini PC aucun jeu ne fonctionne bien », alors que la
        // zone de diagnostic répond bien : l'entrée n'est donc pas en cause,
        // et toutes les pistes examinées se sont révélées sobres — le rendu
        // 3D ne dessine rien, la capture sort aussitôt, le canvas est en
        // pixels CSS, l'image du capteur fait 480×270. Impossible d'en
        // décider depuis une machine sans GPU : seule la borne peut dire où
        // part son temps, et c'est ce que ces quatre mesures rapportent.
        //
        // Le coût du chronomètre lui-même est négligeable — quatre appels à
        // `performance.now()`, que le navigateur sert en quelques dizaines de
        // nanosecondes — et il tourne en permanence pour que la touche I
        // n'ait jamais à attendre.
        const tEntree = performance.now();

        try {
            this.inputs.update(timestamp, this.display);
            this.cursor.update();
            this.capture.update(dt);

            const tMaj = performance.now();
            // Le calque 3D ne s'affiche que s'il sert. Vérifié a CHAQUE image
            // et non une fois au lancement : les deux jeux qui s'en servent
            // posent leurs lumières après `enter()`, si bien qu'un contrôle
            // unique les trouvait vides et masquait leur calque — ils ne
            // dessinaient plus rien du tout. La vérification se réduit a lire
            // la longueur d'un tableau et a la comparer.
            this.display.majCalque3d();

            this.display.beginFrame();
            this.currentState?.update?.(dt);

            const tDessin = performance.now();
            this.currentState?.render?.(this.display);

            const tFin = performance.now();
            this._mesurerPhase('entree', tMaj - tEntree);
            this._mesurerPhase('maj', tDessin - tMaj);
            this._mesurerPhase('dessin', tFin - tDessin);
            this._mesurerPhase('image', tFin - tEntree);

            // La capture lit les canvas ici : après le rendu du jeu, avant
            // les surcouches de debug et avant que le navigateur ne vide le
            // buffer WebGL.
            this.capture.composeFrame();

            this.capture.renderOverlay(this.display.ctx, this.display.virtW, this.display.virtH);
            this.stats.render(this.display.ctx, dt);
            this.debug.update();
            this.display.done();

            // Le compteur de FPS tourne en permanence, même masqué :
            // c'est lui qui renseigne le gestionnaire de qualité.
            this.quality.update(dt, this.stats.fps, this.inputs.lastInferenceMs);
            const notice = this.quality.takeNotice();
            if (notice) this.header.flashNotice(notice);

            // Un changement de source se voit a l ecran, pas seulement dans
            // la console : le repli synthetise un squelette immobile, qui
            // passe sinon pour un plantage.
            const avisSource = this.inputs.prendreAvisSource?.();
            if (avisSource) this.header.flashNotice(avisSource);
        } catch (error) {
            // Un jeu qui plante ne doit pas figer toute la borne
            console.error('❌ Erreur dans la boucle de jeu :', error);
            this.loadGame(MENU_ID);
        }
    }
}

const MENU_ID = 'menu_holo';

const BEEPS = {
    hover: { wave: 'sine', frequency: 420, gain: 0.025, duration: 0.09 },
    select: { wave: 'triangle', frequency: 660, gain: 0.07, duration: 0.14 }
};
