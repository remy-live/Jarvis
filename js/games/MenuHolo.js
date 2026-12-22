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
        // L'indication vaut pour les deux sources : le curseur virtuel du
        // CursorController pilote le menu avec la Kinect comme avec la
        // webcam, et seul le mode « fallback » s'en remet à la souris.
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
