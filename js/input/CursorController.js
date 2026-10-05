import { CONFIG } from '../core/Config.js';
import { playerColor } from '../core/Theme.js';

/**
 * CURSEUR VIRTUEL
 *
 * Sans souris, on valide en gardant la main sur un bouton : un anneau se
 * remplit puis déclenche le clic. Un pincement pouce/index raccourcit
 * l'attente.
 *
 * Pointer du doigt n'a ni la précision ni la stabilité d'une souris. Trois
 * aménagements, sans lesquels viser est un travail :
 *
 *   - AIMANTATION : un bouton proche attire le curseur. Les gouttières
 *     entre les cartes ne sont plus des trous où le pointeur tombe.
 *   - TOLÉRANCE : sortir de la cible une fraction de seconde ne remet pas
 *     la jauge à zéro, elle redescend doucement. Le tremblement naturel de
 *     la main ne fait plus tout recommencer.
 *   - ARMEMENT : après un clic ou un changement d'écran, le curseur reste
 *     inerte un instant. Revenir au menu ne lance plus la carte qui se
 *     trouvait sous le doigt.
 */
export class CursorController {
    /**
     * @param {object} options
     * @param {() => Array} options.getPlayers - renvoie les joueurs courants
     * @param {(id: number) => boolean} [options.isNativePointer] - ce joueur
     *        pilote-t-il déjà un vrai pointeur (souris, tactile) ?
     * @param {(type: string) => void} [options.onSound] - retour sonore
     */
    constructor({ getPlayers, isNativePointer = () => false, onSound = () => {} }) {
        this.getPlayers = getPlayers;
        this.isNativePointer = isNativePointer;
        this.onSound = onSound;
        this.dwellTime = CONFIG.engine.dwellTime;

        this.cursors = new Map();
        this._armedAt = 0;
        this._lastUpdate = 0;

        // Le DOM cliquable ne bouge qu'aux changements de scène : inutile
        // de le requêter — et de mesurer ses positions — à chaque frame.
        this._elements = new Set();
        this._elementsDirty = true;
        this._rects = null;

        // Les rectangles mesurés ne valent plus rien après un redimensionnement
        this._onResize = () => { this._rects = null; };
        window.addEventListener('resize', this._onResize);
    }

    /** À appeler dès que des éléments cliquables apparaissent ou disparaissent. */
    invalidate() {
        this._elementsDirty = true;
    }

    /**
     * Rend le curseur inerte pendant un instant.
     *
     * À appeler quand l'écran change sous le doigt : le joueur n'a pas eu
     * le temps de voir ce qui est apparu, valider à sa place serait une
     * décision prise pour lui.
     */
    disarm(delay = CONFIG.engine.armDelay) {
        this._armedAt = performance.now() + delay;
        for (const cursor of this.cursors.values()) this._reset(cursor);
    }

    get isArmed() {
        return performance.now() >= this._armedAt;
    }

    update() {
        const now = performance.now();
        const dt = this._lastUpdate ? Math.min(now - this._lastUpdate, 100) : 16;
        this._lastUpdate = now;

        const players = this.getPlayers();
        const armed = this.isArmed;

        for (let id = 0; id < 2; id++) {
            // Avec une vraie souris, le pointeur du système fait déjà le
            // travail : doubler d'un curseur virtuel qui valide au survol
            // déclencherait des clics involontaires dès qu'on s'arrête.
            if (this.isNativePointer(id)) {
                this.cursors.get(id)?.el.style.setProperty('display', 'none');
                continue;
            }

            const player = players[id];
            const cursor = this._getCursor(id);

            if (!player || !player.detected) {
                cursor.el.style.display = 'none';
                this._reset(cursor);
                continue;
            }

            cursor.el.style.display = 'block';
            cursor.el.style.transform = `translate3d(${player.x}px, ${player.y}px, 0)`;
            cursor.el.classList.toggle('cursor-disarmed', !armed);

            this._updateTarget(cursor, player, dt, armed);
        }
    }

    /** Supprime les curseurs du DOM. */
    dispose() {
        window.removeEventListener('resize', this._onResize);
        for (const cursor of this.cursors.values()) cursor.el.remove();
        this.cursors.clear();
    }

    // ----------------------------------------------------------

    _updateTarget(cursor, player, dt, armed) {
        const hovered = this._hitTest(player);

        // Pincement : seul un pincement FRANC, commencé alors qu'on vise
        // déjà, vaut validation. Arriver sur un bouton la main déjà fermée
        // ne doit rien déclencher — c'est le cas typique de la main qui
        // revient vers l'écran, repliée.
        const pinchEdge = player.isClicking && !cursor.wasClicking;
        cursor.wasClicking = player.isClicking;

        if (!hovered) {
            if (!this._keepDuringGrace(cursor, dt)) this._reset(cursor);
            return;
        }
        if (hovered !== cursor.hoveredElement) this._acquire(cursor, hovered);

        if (cursor.triggered) return;

        cursor.lostFor = 0;
        if (!armed) {
            // Inerte : on montre la cible, mais la jauge ne monte pas
            cursor.progress = 0;
            this._paint(cursor);
            return;
        }

        cursor.progress = Math.min(this.dwellTime, cursor.progress + dt);
        this._paint(cursor);

        if (cursor.progress >= this.dwellTime || pinchEdge) this._click(cursor, cursor.hoveredElement);
    }

    /** Nouvelle cible : on repart de zéro, avec le retour visuel qui va avec. */
    _acquire(cursor, element) {
        this._release(cursor);
        cursor.hoveredElement = element;
        cursor.progress = 0;
        cursor.lostFor = 0;
        cursor.triggered = false;
        cursor.el.classList.add('cursor-locked');
        element.classList.add('is-targeted');
        this.onSound('hover');
    }

    /**
     * Cible perdue : on la garde un instant, et la jauge redescend au lieu
     * de s'effondrer. Revenir dessus reprend donc où l'on en était.
     *
     * @returns {boolean} true si la cible est conservée
     */
    _keepDuringGrace(cursor, dt) {
        if (!cursor.hoveredElement || cursor.triggered) return false;

        cursor.lostFor += dt;
        if (cursor.lostFor > CONFIG.engine.dwellGrace) return false;

        cursor.progress = Math.max(0, cursor.progress - dt * 1.5);
        this._paint(cursor);
        return true;
    }

    _paint(cursor) {
        const ratio = cursor.progress / this.dwellTime;
        cursor.ring.style.strokeDashoffset = RING_LENGTH * (1 - ratio);
        cursor.hoveredElement?.style.setProperty('--dwell', ratio.toFixed(3));
    }

    /**
     * Ce qui se trouve sous le curseur, ou, à défaut, le bouton le plus
     * proche à portée d'aimant.
     *
     * On demande d'abord au navigateur : comparer des rectangles ignore
     * l'empilement, et le curseur viserait un bouton caché derrière une
     * surcouche (la pellicule ouverte par-dessus la modale, par exemple).
     */
    _hitTest(player) {
        const top = document.elementFromPoint(player.x, player.y);
        const interactive = this._getElements();

        for (let node = top; node && node !== document.body; node = node.parentElement) {
            if (interactive.has(node)) return node;
        }

        return this._magnet(player);
    }

    /** Bouton le plus proche dans le rayon d'aimantation, ou null. */
    _magnet(player) {
        const radius = CONFIG.engine.magnetRadius;
        let best = null;
        let bestRect = null;
        let bestDistance = radius;

        for (const { element, rect } of this._getRects()) {
            // Distance du point au rectangle, nulle à l'intérieur
            const dx = Math.max(rect.left - player.x, 0, player.x - rect.right);
            const dy = Math.max(rect.top - player.y, 0, player.y - rect.bottom);
            const distance = Math.hypot(dx, dy);

            if (distance < bestDistance) {
                bestDistance = distance;
                best = element;
                bestRect = rect;
            }
        }
        if (!best) return null;

        // L'aimant ne doit pas traverser ce qui recouvre l'écran : sous la
        // pellicule ou la modale, les boutons du fond restent hors de
        // portée. On vérifie donc que la cible est bien au premier plan.
        const probe = document.elementFromPoint(
            bestRect.left + bestRect.width / 2,
            bestRect.top + bestRect.height / 2
        );
        return probe && (probe === best || best.contains(probe)) ? best : null;
    }

    _getElements() {
        if (this._elementsDirty) {
            this._elements = new Set(document.querySelectorAll(INTERACTIVE_SELECTOR));
            this._elementsDirty = false;
            this._rects = null;
        }
        return this._elements;
    }

    /**
     * Rectangles des cibles, mesurés une fois par écran.
     *
     * Les lire à chaque frame forcerait autant de recalculs de mise en page
     * — c'est précisément ce que coûtait l'ancien masque DOM.
     */
    _getRects() {
        this._getElements();
        if (!this._rects) {
            this._rects = [];
            for (const element of this._elements) {
                const rect = element.getBoundingClientRect();
                if (rect.width > 0 && rect.height > 0) this._rects.push({ element, rect });
            }
        }
        return this._rects;
    }

    _getCursor(id) {
        const existing = this.cursors.get(id);
        if (existing) return existing;

        const el = document.createElement('div');
        el.className = 'virtual-cursor';
        el.id = `cursor-p${id}`;
        el.style.setProperty('--cursor-color', playerColor(id));
        el.innerHTML = `
            <div class="cursor-scaler">
                <svg class="progress-ring" width="60" height="60" viewBox="0 0 60 60">
                    <circle class="ring-bg" cx="30" cy="30" r="22"/>
                    <circle class="ring-progress" cx="30" cy="30" r="22"/>
                </svg>
                <div class="cursor-dot"></div>
            </div>
        `;
        document.body.appendChild(el);

        const cursor = {
            el,
            ring: el.querySelector('.ring-progress'),
            progress: 0,
            lostFor: 0,
            hoveredElement: null,
            triggered: false,
            wasClicking: false
        };
        this.cursors.set(id, cursor);
        return cursor;
    }

    /** Rend son apparence normale à la cible qu'on quitte. */
    _release(cursor) {
        const element = cursor.hoveredElement;
        if (!element) return;
        element.classList.remove('is-targeted');
        element.style.removeProperty('--dwell');
    }

    _reset(cursor) {
        this._release(cursor);
        cursor.hoveredElement = null;
        cursor.progress = 0;
        cursor.lostFor = 0;
        cursor.triggered = false;
        cursor.el.classList.remove('cursor-locked', 'cursor-clicked');
        cursor.ring.style.strokeDashoffset = RING_LENGTH;
    }

    _click(cursor, element) {
        cursor.triggered = true;
        cursor.el.classList.add('cursor-clicked');
        this.onSound('select');

        // Un clic change souvent d'écran : on désarme pour que ce qui
        // apparaît sous le doigt ne soit pas validé dans la foulée. Le
        // curseur, lui, garde son éclair de confirmation.
        this._armedAt = performance.now() + CONFIG.engine.armDelay;
        element.click();

        setTimeout(() => this._reset(cursor), 300);
    }
}

/** Circonférence de l'anneau de progression (r = 22). */
const RING_LENGTH = 138;

const INTERACTIVE_SELECTOR = '#ui-header button, #ui-header .switch-opt, .interactive';
