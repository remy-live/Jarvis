import { Game } from '../core/Game.js';
import { Registry, registerGame } from '../core/GameRegistry.js';
import { CONFIG } from '../core/Config.js';
import { THEME } from '../core/Theme.js';

/**
 * MENU PRINCIPAL
 *
 * Entièrement construit à partir du registre : icône, couleur, description
 * et nombre de joueurs viennent de la déclaration de chaque jeu.
 *
 * Trois façons d'entrer dans un jeu : le pointer à la main (ou à la souris),
 * naviguer aux flèches et valider à Entrée, ou laisser le hasard choisir.
 */
/**
 * Jeux par page.
 *
 * Douze tiennent en quatre colonnes sur trois rangs sans rien comprimer.
 * Au-delà, la grille défilait — inutilisable à la main levée, où viser une
 * barre de défilement demande une précision qu'on n'a pas à deux mètres.
 * Mieux vaut deux pages franches qu'un écran tassé.
 */
const PER_PAGE = 12;

/**
 * Délai pendant lequel un survol est ignoré après un redessin, en
 * millisecondes. Assez pour couvrir l'apparition des cartes, assez court
 * pour qu'un vrai mouvement de souris ne soit jamais perdu.
 */
const HOVER_GRACE = 250;

/**
 * Validation à la main, sans clavier ni souris.
 *
 * Le menu était navigable au clavier seulement : il demandait des mains à
 * l'InputSystem, affichait « pointez une carte et gardez la main immobile »,
 * mais ne lisait jamais le curseur. Devant la borne, on ne pouvait donc pas
 * choisir son jeu.
 *
 * Deux façons de valider, parce qu'aucune ne suffit seule :
 *
 *  - LE PINCEMENT, immédiat, pour qui sait fermer la main. La Kinect le
 *    rapporte bien, mais il reste un geste à apprendre.
 *  - LE MAINTIEN, pour tous les autres : garder la main sur une carte une
 *    seconde la lance. C'est ce que promettait déjà l'indication à l'écran.
 *
 * La tolérance élargit chaque élément : viser un bouton avec le bout du
 * doigt, à deux mètres, demande une précision que le capteur n'a pas.
 */
const MAINTIEN_S = 1.0;
const TOLERANCE_PX = 16;

/**
 * Déplacement toléré pendant le maintien, en pixels.
 *
 * L'indication promet « gardez la main immobile », et il faut l'exiger :
 * sans cela, une main qui balaie la grille lance la carte sur laquelle elle
 * s'attarde une seconde, sans que personne n'ait rien choisi. On ne compte
 * donc le maintien que tant que la main reste près de l'endroit où elle
 * s'est posée.
 *
 * Quarante pixels : au-delà du tremblement d'un bras tendu, en deçà d'un
 * déplacement d'une carte à l'autre.
 */
const IMMOBILE_PX = 40;

const FILTERS = [
    { id: 'all', label: 'Tous', match: () => true },
    { id: 'solo', label: 'Seul', match: (game) => game.solo !== false },
    { id: 'duo', label: 'À deux', match: (game) => game.players > 1 }
];

export class MenuHolo extends Game {
    constructor(engine) {
        super(engine);
        this.id = 'menu_holo';
        this.name = 'MENU PRINCIPAL';
        this.isMenu = true;

        this.filter = 'all';
        this.focusIndex = 0;
        this.page = 0;
        this._renderedAt = 0;
        this._vise = null;        // élément cliquable sous la main
        this._maintien = 0;       // secondes passées dessus, main immobile
        this._ancre = null;       // où la main s'est posée
        this._pincait = false;
        this._bloque = null;      // déjà validé, attend qu'on le quitte
        this._onKeyDown = (event) => this._handleKey(event);
    }

    enter() {
        // Caméra en fond : on se voit avant de jouer, c'est l'effet borne
        this.setup({
            cameraMode: 'fullscreen',
            hands: true,
            pose: false,
            face: false,
            smoothing: CONFIG.input.menuSmoothing
        });

        this.game.display.setBackground(THEME.bg);
        this.game.audio.setupGameAudio(null);

        this.root = this._build();
        this.game.display.gameLayer.replaceChildren(this.root);
        this._renderGrid();

        window.addEventListener('keydown', this._onKeyDown);
    }

    exit() {
        this.clearTimers();
        window.removeEventListener('keydown', this._onKeyDown);
        this.game.display.gameLayer.replaceChildren();
        this.game.invalidateInteractives();
    }

    // ==========================================================
    //  CONSTRUCTION
    // ==========================================================

    update(dt) {
        if (!this.root || this._launching) return;

        const joueur = this.game.inputs.players?.[0];
        const vise = this._elementVise(joueur);

        if (vise !== this._vise) {
            this._quitterVise();
            this._vise = vise;
            if (vise) {
                vise.classList.add('is-pointed');
                this.game.playSound('hover');

                // La mise en avant suit la main comme elle suit le clavier :
                // deux repères visuels concurrents dérouteraient.
                const rang = this.cards?.indexOf(vise) ?? -1;
                if (rang >= 0) {
                    this.focusIndex = this.page * PER_PAGE + rang;
                    this._applyFocus();
                }
            }
        }

        const pince = joueur?.isClicking === true;
        const vientDePincer = pince && !this._pincait;
        this._pincait = pince;

        if (!vise) { this._maintien = 0; this._ancre = null; this._bloque = null; return; }

        // Après une validation par maintien, il faut quitter l'élément avant
        // de pouvoir le valider à nouveau : sinon une main posée sur un filtre
        // le rejouerait indéfiniment.
        if (this._bloque === vise) return;

        // La main doit rester où elle s'est posée. Si elle s'en éloigne, le
        // maintien repart de l'endroit où elle se trouve maintenant : le
        // joueur qui promène sa main ne valide rien, celui qui vise et
        // s'immobilise valide en une seconde.
        if (!this._ancre || Math.hypot(joueur.x - this._ancre.x, joueur.y - this._ancre.y) > IMMOBILE_PX) {
            this._ancre = { x: joueur.x, y: joueur.y };
            this._maintien = 0;
        }

        this._maintien += dt;
        vise.style.setProperty('--maintien',
            Math.min(1, this._maintien / MAINTIEN_S).toFixed(3));

        if (vientDePincer || this._maintien >= MAINTIEN_S) {
            // Repère pour les épreuves : la jauge atteinte au moment de
            // valider. Le temps réel ne distingue pas un pincement d'un
            // maintien quand le navigateur bride ses images ; le temps de
            // jeu, lui, le dit sans ambiguïté.
            if (typeof window !== 'undefined') {
                window.__jaugeAuLancement = Math.min(1, this._maintien / MAINTIEN_S);
            }
            this._bloque = vise;
            this._maintien = 0;
            vise.style.removeProperty('--maintien');
            vise.click();
        }
    }

    /** L'élément cliquable sous la main, le plus proche en cas de recouvrement. */
    _elementVise(joueur) {
        if (!joueur?.detected || !Number.isFinite(joueur.x)) return null;

        // Les coordonnées virtuelles SONT des pixels CSS — `virtW` vaut
        // `window.innerWidth` — donc comparables aux rectangles du DOM sans
        // conversion. `elementFromPoint` serait plus court, mais les calques
        // de rendu posés par-dessus intercepteraient le test.
        const x = joueur.x;
        const y = joueur.y;
        let meilleur = null;
        let meilleureDistance = Infinity;

        for (const element of this.root.querySelectorAll('.interactive')) {
            if (element.disabled) continue;
            const r = element.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            if (x < r.left - TOLERANCE_PX || x > r.right + TOLERANCE_PX) continue;
            if (y < r.top - TOLERANCE_PX || y > r.bottom + TOLERANCE_PX) continue;

            const d = Math.hypot(x - (r.left + r.right) / 2, y - (r.top + r.bottom) / 2);
            if (d < meilleureDistance) { meilleureDistance = d; meilleur = element; }
        }
        return meilleur;
    }

    _quitterVise() {
        if (!this._vise) return;
        this._vise.classList.remove('is-pointed');
        this._vise.style.removeProperty('--maintien');
        this._vise = null;
        this._maintien = 0;
        this._ancre = null;
    }

    _build() {
        const root = document.createElement('div');
        root.className = 'menu';
        root.innerHTML = `
            <header class="menu__head">
                <p class="menu__eyebrow">Borne gestuelle</p>
                <h1 class="menu__title">Jarvis <span>Arcade</span></h1>
            </header>

            <nav class="menu__filters" aria-label="Filtrer les jeux"></nav>

            <div class="menu__grid" role="list"></div>

            <nav class="menu__pager" aria-label="Pages de jeux">
                <button class="pager__arrow interactive" type="button" data-step="-1"
                        aria-label="Page précédente">‹</button>
                <div class="pager__dots" role="tablist"></div>
                <button class="pager__arrow interactive" type="button" data-step="1"
                        aria-label="Page suivante">›</button>
            </nav>

            <footer class="menu__foot">
                <button class="menu__random interactive" type="button">Au hasard</button>
                <p class="menu__hint"></p>
            </footer>
        `;

        const filters = root.querySelector('.menu__filters');
        for (const filter of FILTERS) {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'chip interactive';
            chip.dataset.filter = filter.id;
            chip.textContent = filter.label;
            chip.addEventListener('click', () => this._setFilter(filter.id));
            filters.appendChild(chip);
        }

        for (const arrow of root.querySelectorAll('.pager__arrow')) {
            arrow.addEventListener('click', () => this._turnPage(Number(arrow.dataset.step)));
        }

        root.querySelector('.menu__random').addEventListener('click', () => this._launchRandom());
        // L'indication vaut pour les deux sources : la main pilote le menu
        // avec la Kinect comme avec la webcam.
        root.querySelector('.menu__hint').textContent = this.game.inputs.mode === 'fallback'
            ? 'Clic pour valider · flèches et Entrée · ← → aux bords pour changer de page · C photo · R vidéo'
            : 'Pointez une carte : pincez, ou gardez la main immobile · ‹ › pour changer de page · C photo · R vidéo';

        return root;
    }

    _setFilter(id) {
        if (this.filter === id) return;
        this.filter = id;
        this.focusIndex = 0;
        this.page = 0;
        this._renderedAt = 0;
        this._renderGrid();
        this.game.playSound('hover');
    }

    _visibleGames() {
        const filter = FILTERS.find((f) => f.id === this.filter) || FILTERS[0];
        return Registry.getPlayable().filter(filter.match);
    }

    _renderGrid() {
        const grid = this.root.querySelector('.menu__grid');
        const games = this._visibleGames();

        this.root.querySelectorAll('.chip').forEach((chip) => {
            chip.classList.toggle('is-active', chip.dataset.filter === this.filter);
        });

        grid.replaceChildren();

        // La page suit le jeu mis en avant : les flèches peuvent ainsi
        // traverser les pages sans que l'appelant ait à y penser.
        const pages = Math.max(1, Math.ceil(games.length / PER_PAGE));
        this.page = Math.min(Math.max(0, this.page), pages - 1);
        if (games.length) this.page = Math.floor(this.focusIndex / PER_PAGE);

        const debut = this.page * PER_PAGE;
        const lot = games.slice(debut, debut + PER_PAGE);

        if (games.length === 0) {
            const empty = document.createElement('p');
            empty.className = 'menu__empty';
            empty.textContent = 'Aucun jeu dans cette catégorie.';
            grid.appendChild(empty);
        } else {
            lot.forEach((entry, index) => grid.appendChild(this._createCard(entry, debut + index)));
        }

        this.cards = Array.from(grid.querySelectorAll('.card'));
        this._renderedAt = performance.now();
        this._renderPager(pages);
        this._applyFocus();

        // Le curseur virtuel garde en cache la liste des cibles cliquables
        this.game.invalidateInteractives();
    }

    _createCard(entry, index) {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'card interactive';
        card.dataset.id = entry.id;
        card.setAttribute('role', 'listitem');
        card.style.setProperty('--card-accent', entry.color);

        card.innerHTML = `
            <span class="card__icon" aria-hidden="true"></span>
            <span class="card__body">
                <span class="card__name"></span>
                <span class="card__desc"></span>
            </span>
            <span class="card__players"></span>
        `;

        // textContent : un nom de jeu ne doit jamais pouvoir injecter du HTML
        card.querySelector('.card__icon').textContent = entry.icon;
        card.querySelector('.card__name').textContent = entry.name;
        card.querySelector('.card__desc').textContent = entry.description;
        card.querySelector('.card__players').textContent = entry.players > 1 ? '1–2' : '1';

        card.addEventListener('click', () => this._launch(entry, card));
        card.addEventListener('mouseenter', () => {
            // Un changement de page fait apparaître une carte sous une souris
            // immobile, ce qui déclenche « mouseenter » sans que personne
            // n'ait bougé : la carte volait alors la mise en avant que le
            // changement de page venait d'établir. L'intention explicite doit
            // l'emporter sur un survol fortuit.
            if (performance.now() - this._renderedAt < HOVER_GRACE) return;

            this.focusIndex = index;
            this._applyFocus();
        });

        return card;
    }

    // ==========================================================
    //  NAVIGATION
    // ==========================================================

    _handleKey(event) {
        const games = this._visibleGames();
        if (games.length === 0) return;

        const columns = this._columnCount();
        let handled = true;

        switch (event.key) {
            case 'ArrowRight': this.focusIndex = (this.focusIndex + 1) % games.length; break;
            case 'ArrowLeft': this.focusIndex = (this.focusIndex - 1 + games.length) % games.length; break;
            case 'ArrowDown': this.focusIndex = Math.min(games.length - 1, this.focusIndex + columns); break;
            case 'ArrowUp': this.focusIndex = Math.max(0, this.focusIndex - columns); break;
            case 'Tab':
                this._setFilter(FILTERS[(FILTERS.findIndex((f) => f.id === this.filter) + 1) % FILTERS.length].id);
                break;
            case 'PageDown': this._turnPage(1); return event.preventDefault();
            case 'PageUp': this._turnPage(-1); return event.preventDefault();
            case 'Enter':
                this._launch(games[this.focusIndex], this._cardAt(this.focusIndex));
                break;
            default: handled = false;
        }

        if (!handled) return;
        event.preventDefault();

        // Franchir un bord de page redessine la grille ; sinon on se contente
        // de déplacer la mise en avant.
        if (Math.floor(this.focusIndex / PER_PAGE) !== this.page) this._renderGrid();
        else this._applyFocus();
    }

    /**
     * Pastilles et flèches de page.
     *
     * Les flèches restent dans le document même à une seule page, mais
     * désactivées : une barre qui apparaît et disparaît déplacerait la
     * grille sous le doigt du joueur au moment où il vise.
     */
    _renderPager(pages) {
        const pager = this.root.querySelector('.menu__pager');
        const dots = pager.querySelector('.pager__dots');

        pager.classList.toggle('is-single', pages <= 1);
        dots.replaceChildren();

        for (let i = 0; i < pages; i++) {
            const dot = document.createElement('button');
            dot.type = 'button';
            dot.className = 'pager__dot interactive';
            dot.setAttribute('role', 'tab');
            dot.setAttribute('aria-selected', String(i === this.page));
            dot.setAttribute('aria-label', `Page ${i + 1} sur ${pages}`);
            dot.textContent = String(i + 1);
            dot.classList.toggle('is-active', i === this.page);
            dot.addEventListener('click', () => this._goToPage(i));
            dots.appendChild(dot);
        }

        for (const arrow of pager.querySelectorAll('.pager__arrow')) {
            const step = Number(arrow.dataset.step);
            arrow.disabled = pages <= 1
                || (step < 0 && this.page === 0)
                || (step > 0 && this.page === pages - 1);
        }
    }

    _turnPage(step) {
        const games = this._visibleGames();
        const pages = Math.max(1, Math.ceil(games.length / PER_PAGE));
        this._goToPage(Math.min(pages - 1, Math.max(0, this.page + step)));
    }

    /** Change de page et met en avant la première carte qui s'y trouve. */
    _goToPage(page) {
        const games = this._visibleGames();
        const cible = page * PER_PAGE;
        if (cible === this.focusIndex && page === this.page) return;

        this.focusIndex = Math.min(games.length - 1, Math.max(0, cible));
        this._renderGrid();
        this.game.playSound('hover');
    }

    /** Nombre de colonnes réellement affichées (la grille est fluide). */
    _columnCount() {
        if (!this.cards?.length) return 1;
        const firstTop = this.cards[0].offsetTop;
        const sameRow = this.cards.filter((card) => card.offsetTop === firstTop);
        return Math.max(1, sameRow.length);
    }

    /**
     * Met en avant la carte visée.
     *
     * `focusIndex` porte sur la liste filtrée entière, les cartes sur la
     * page seule : c'est ce décalage qui permet aux flèches de traverser les
     * pages sans cas particulier.
     */
    _applyFocus() {
        if (!this.cards?.length) return;

        const local = this.focusIndex - this.page * PER_PAGE;
        this.cards.forEach((card, i) => card.classList.toggle('is-focused', i === local));
    }

    /** Carte affichée pour un rang de la liste filtrée, ou null. */
    _cardAt(index) {
        return this.cards?.[index - this.page * PER_PAGE] || null;
    }

    _launchRandom() {
        const games = this._visibleGames();
        if (games.length === 0) return;

        // Le tirage porte sur tous les jeux, pas sur la page affichée. Si le
        // sort désigne une autre page, on l'affiche d'abord : sans cela, la
        // carte qui s'illumine ne serait pas celle qui se lance.
        const index = Math.floor(Math.random() * games.length);
        if (Math.floor(index / PER_PAGE) !== this.page) {
            this.focusIndex = index;
            this._renderGrid();
        }
        this._launch(games[index], this._cardAt(index));
    }

    _launch(entry, card) {
        if (!entry || this._launching) return;
        this._launching = true;

        this.game.playSound('select');
        card?.classList.add('is-launching');
        this.after(140, () => this.game.loadGame(entry.id));
    }
}

registerGame({
    id: 'menu_holo',
    name: 'MENU PRINCIPAL',
    icon: '🏠',
    color: '#8fa6b8',
    // Le menu suit deux personnes : c'est là qu'un second joueur rejoint
    players: 2,
    isMenu: true,
    class: MenuHolo
});
