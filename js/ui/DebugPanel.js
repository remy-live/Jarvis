/**
 * ZONE DE DIAGNOSTIC (touche I)
 *
 * Le compteur de la touche F répond à « est-ce que ça rame ». Celle-ci
 * répond à « pourquoi », et surtout permet d'ESSAYER — lire des chiffres
 * ne suffisait pas.
 *
 * Elle montre ce qui manquait :
 *
 *   - le délégué RÉELLEMENT obtenu, pas celui qu'on a demandé. Le worker
 *     se rabat en cascade quand le GPU est refusé, et personne ne le
 *     savait : une borne pouvait tourner sur le processeur en croyant
 *     utiliser la carte graphique, ou l'inverse.
 *   - le coût PAR détecteur. Les trois s'alternent et n'ont pas le même
 *     prix ; une moyenne unique les confond et accuse un innocent.
 *   - le débit MESURÉ, pas déduit. Entre le cadencement, les images
 *     sautées et les analyses évitées, la théorie et la réalité divergent.
 *
 * Et elle laisse agir : changer de délégué à chaud, activer un détecteur,
 * et lancer un banc d'essai qui chronomètre les trois modèles sur GPU puis
 * sur processeur. Deviner le bon délégué d'après le nom de la carte s'est
 * révélé faux sur un GPU faible mais bien réel — le mesurer ne peut pas
 * l'être.
 *
 * Tout le relevé se copie d'un bouton : sur une borne qu'on débogue à
 * distance, un relevé collé vaut mieux qu'une description.
 */
export class DebugPanel {
    /** @param {import('../core/Engine.js').Engine} engine */
    constructor(engine) {
        this.engine = engine;
        this.visible = false;
        this._lastPaint = 0;
        this._busy = false;
        this._bench = null;      // résultats du dernier banc d'essai

        this.dom = document.createElement('div');
        this.dom.id = 'debug-panel';
        this.dom.hidden = true;
        document.body.appendChild(this.dom);

        this._rows = [];
        this._build();
    }

    toggle() {
        this.visible = !this.visible;
        this.dom.hidden = !this.visible;
        if (this.visible) this._paint(true);
    }

    /** Appelé par la boucle du moteur. Ne coûte rien tant qu'il est fermé. */
    update() {
        if (!this.visible) return;

        // Quatre rafraîchissements par seconde : au-delà les chiffres
        // scintillent et deviennent illisibles, et on paie du DOM pour rien.
        const now = performance.now();
        if (now - this._lastPaint < 250) return;
        this._lastPaint = now;
        this._paint(false);
    }

    dispose() {
        this.dom.remove();
    }

    // ==========================================================
    //  BANC D'ESSAI
    // ==========================================================

    /**
     * Chronomètre chaque détecteur sur GPU puis sur processeur.
     *
     * Chaque combinaison impose de recharger le modèle et d'accumuler assez
     * d'analyses pour que la moyenne veuille dire quelque chose. C'est long
     * sur une machine lente — précisément celles qu'on cherche à diagnostiquer
     * — d'où l'affichage de la progression plutôt qu'une attente muette.
     */
    async runBenchmark() {
        if (this._busy) return;

        const inputs = this.engine.inputs;
        if (inputs.mode !== 'vision') {
            this._progress('banc d\'essai : la vision est inactive');
            return;
        }
        if (inputs.backend !== 'worker') {
            this._progress('banc d\'essai : réservé au chemin worker');
            return;
        }

        this._busy = true;
        this._benchButton.disabled = true;

        // État à rendre intact : le joueur est au milieu d'une partie.
        const before = {
            hands: inputs.enableHands,
            pose: inputs.enablePose,
            face: inputs.enableFace,
            delegate: inputs._delegateOverride
        };

        const results = {};

        try {
            for (const delegate of ['GPU', 'CPU']) {
                results[delegate] = {};

                this._progress(`chargement sur ${delegate}…`);
                const ok = await inputs.setDelegate(delegate);
                if (!ok) {
                    for (const kind of KINDS) results[delegate][kind] = { error: 'refusé' };
                    continue;
                }

                for (const kind of KINDS) {
                    this._progress(`${delegate} · ${LABELS[kind]}…`);
                    inputs.setActiveTrackers({
                        hands: kind === 'hand',
                        pose: kind === 'pose',
                        face: kind === 'face'
                    });

                    // Le changement de détecteur doit faire le voyage
                    // jusqu'au worker, qui charge peut-être le modèle au
                    // passage. Mesurer pendant ce temps-là ne donnait rien
                    // sur la première combinaison de chaque délégué.
                    await pause(SETTLE_MS);
                    inputs.resetMeasures();

                    results[delegate][kind] = await this._collect(kind);
                }
            }

            this._bench = results;
            this._progress('banc d\'essai terminé');
        } catch (error) {
            this._progress(`banc d'essai interrompu : ${error.message}`);
        } finally {
            // Restauration, quoi qu'il arrive
            await inputs.setDelegate(before.delegate);
            inputs.setActiveTrackers({
                hands: before.hands, pose: before.pose, face: before.face
            });
            inputs.resetMeasures();

            this._busy = false;
            this._benchButton.disabled = false;
            this._renderBench();
            this._paint(true);
        }
    }

    /**
     * Attend d'avoir assez d'analyses pour que la moyenne tienne debout.
     * @returns {Promise<{ms:number, samples:number}|{error:string}>}
     */
    _collect(kind) {
        const inputs = this.engine.inputs;
        const deadline = performance.now() + BENCH_TIMEOUT;

        return new Promise((resolve) => {
            const tick = () => {
                const diag = inputs.diagnostics;
                const samples = diag.samples[kind];

                // Le délégué OBTENU, pas celui demandé : le worker se rabat
                // sur le processeur quand le GPU le refuse, et sans cette
                // lecture le banc d'essai afficherait la même mesure sous
                // deux étiquettes, en concluant à une égalité imaginaire.
                const actual = diag.models[kind]?.delegate || null;

                if (samples >= BENCH_SAMPLES) {
                    resolve({ ms: diag.cost[kind], samples, actual });
                    return;
                }
                if (performance.now() > deadline) {
                    // Trop lent pour aboutir : c'est en soi un résultat,
                    // et le signaler vaut mieux que d'attendre sans fin.
                    resolve(samples > 0
                        ? { ms: diag.cost[kind], samples, actual, partial: true }
                        : { error: 'aucune analyse' });
                    return;
                }
                setTimeout(tick, 250);
            };
            tick();
        });
    }

    _progress(text) {
        this._benchStatus.textContent = text;
    }

    _renderBench() {
        this._benchBody.innerHTML = '';
        if (!this._bench) return;

        for (const kind of KINDS) {
            const gpu = this._bench.GPU?.[kind];
            const cpu = this._bench.CPU?.[kind];

            const line = document.createElement('div');
            line.className = 'debug-row';

            const label = document.createElement('span');
            label.className = 'debug-label';
            label.textContent = LABELS[kind];

            const value = document.createElement('span');
            value.className = 'debug-value';
            value.textContent = this._benchLine(gpu, cpu);

            // Un écart franc mérite d'être vu, pas cherché
            const verdict = this._verdict(gpu, cpu);
            if (verdict) line.dataset.level = 'warn';

            line.append(label, value);
            this._benchBody.appendChild(line);
        }
    }

    _benchLine(gpu, cpu) {
        const part = (asked, result) => {
            if (!result) return `${asked} —`;
            if (result.error) return `${asked} ${result.error}`;

            // Le délégué demandé n'a pas été obtenu : le dire, sans quoi la
            // comparaison ment.
            const label = result.actual && result.actual !== asked
                ? `${asked}→${result.actual}`
                : asked;
            return `${label} ${result.ms.toFixed(0)} ms${result.partial ? '*' : ''}`;
        };

        let text = `${part('GPU', gpu)}   ·   ${part('CPU', cpu)}`;
        const verdict = this._verdict(gpu, cpu);
        if (verdict) text += `   →   ${verdict}`;
        return text;
    }

    /**
     * « CPU 8,8× plus rapide », ou rien si l'écart ne vaut pas qu'on en parle.
     *
     * Deux mesures qui ont tourné sur le même délégué ne se comparent pas :
     * c'est le même calcul deux fois, et tout verdict serait du bruit.
     */
    _verdict(gpu, cpu) {
        if (!gpu?.ms || !cpu?.ms) return '';
        if (gpu.actual && cpu.actual && gpu.actual === cpu.actual) {
            return `un seul délégué disponible (${gpu.actual})`;
        }

        const ratio = gpu.ms / cpu.ms;
        if (ratio > 1.3) return `CPU ${ratio.toFixed(1)}× plus rapide`;
        if (ratio < 0.77) return `GPU ${(1 / ratio).toFixed(1)}× plus rapide`;
        return 'écart négligeable';
    }

    // ==========================================================
    //  CONSTRUCTION
    // ==========================================================

    _build() {
        const head = document.createElement('div');
        head.className = 'debug-head';
        head.innerHTML = '<span class="debug-title">DIAGNOSTIC</span>';

        const copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'debug-btn';
        copy.textContent = 'Copier';
        copy.addEventListener('click', () => this._copy(copy));

        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'debug-btn';
        close.textContent = 'Fermer';
        close.addEventListener('click', () => this.toggle());

        head.append(copy, close);

        this.body = document.createElement('div');
        this.body.className = 'debug-body';

        this.dom.append(head, this.body);

        this._buildControls();
        this._buildBench();

        for (const section of this._sections()) {
            this._sectionTitle(section.title);
            for (const row of section.rows) this._row(row);
        }
    }

    _sectionTitle(text) {
        const title = document.createElement('div');
        title.className = 'debug-section';
        title.textContent = text;
        this.body.appendChild(title);
        return title;
    }

    _row(row, parent = this.body) {
        const line = document.createElement('div');
        line.className = 'debug-row';

        const label = document.createElement('span');
        label.className = 'debug-label';
        label.textContent = row.label;

        const value = document.createElement('span');
        value.className = 'debug-value';

        line.append(label, value);
        parent.appendChild(line);

        this._rows.push({ ...row, element: value, line });
        return line;
    }

    _buildControls() {
        this._sectionTitle('CONTRÔLES');

        // --- Délégué ---
        const delegateRow = document.createElement('div');
        delegateRow.className = 'debug-row';
        delegateRow.innerHTML = '<span class="debug-label">Délégué</span>';

        const delegateGroup = document.createElement('span');
        delegateGroup.className = 'debug-value debug-group';

        this._delegateButtons = {};
        for (const [value, text] of [[null, 'auto'], ['GPU', 'GPU'], ['CPU', 'CPU']]) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'debug-chip';
            button.textContent = text;
            button.addEventListener('click', async () => {
                if (this._busy) return;
                this._busy = true;
                this._progress(`bascule sur ${text}…`);
                const ok = await this.engine.inputs.setDelegate(value);
                this._progress(ok ? `délégué : ${text}` : `délégué ${text} refusé`);
                this._busy = false;
                this._paint(true);
            });
            delegateGroup.appendChild(button);
            this._delegateButtons[String(value)] = button;
        }

        delegateRow.appendChild(delegateGroup);
        this.body.appendChild(delegateRow);

        // --- Détecteurs ---
        const detectorRow = document.createElement('div');
        detectorRow.className = 'debug-row';
        detectorRow.innerHTML = '<span class="debug-label">Détecteurs</span>';

        const detectorGroup = document.createElement('span');
        detectorGroup.className = 'debug-value debug-group';

        this._detectorButtons = {};
        for (const kind of KINDS) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'debug-chip';
            button.textContent = LABELS[kind];
            button.addEventListener('click', () => {
                if (this._busy) return;
                const inputs = this.engine.inputs;

                // Le modèle d'un détecteur jamais demandé n'est pas chargé :
                // l'activer ici le fait venir, ce qui permet de le mesurer
                // sans passer par un jeu qui s'en sert.
                inputs.setActiveTrackers({
                    hands: kind === 'hand' ? !inputs.enableHands : inputs.enableHands,
                    pose: kind === 'pose' ? !inputs.enablePose : inputs.enablePose,
                    face: kind === 'face' ? !inputs.enableFace : inputs.enableFace
                });
                this._paint(true);
            });
            detectorGroup.appendChild(button);
            this._detectorButtons[kind] = button;
        }

        detectorRow.appendChild(detectorGroup);
        this.body.appendChild(detectorRow);

        // --- Miroir Kinect ---
        const mirrorRow = document.createElement('div');
        mirrorRow.className = 'debug-row';
        mirrorRow.innerHTML = '<span class="debug-label">Miroir Kinect</span>';

        const mirrorGroup = document.createElement('span');
        mirrorGroup.className = 'debug-value debug-group';

        this._mirrorButton = document.createElement('button');
        this._mirrorButton.type = 'button';
        this._mirrorButton.className = 'debug-chip';
        this._mirrorButton.textContent = 'Inverser';
        this._mirrorButton.addEventListener('click', () => {
            this.engine.inputs.toggleKinectMirror();
            this._paint(true);
        });

        const mirrorHint = document.createElement('span');
        mirrorHint.className = 'debug-status';
        mirrorHint.textContent = 'levez la main droite : le rond doit afficher D';

        mirrorGroup.append(this._mirrorButton, mirrorHint);
        mirrorRow.appendChild(mirrorGroup);
        this.body.appendChild(mirrorRow);

        // --- Banc d'essai ---
        const benchRow = document.createElement('div');
        benchRow.className = 'debug-row';
        benchRow.innerHTML = '<span class="debug-label">Banc d\'essai</span>';

        const benchGroup = document.createElement('span');
        benchGroup.className = 'debug-value debug-group';

        this._benchButton = document.createElement('button');
        this._benchButton.type = 'button';
        this._benchButton.className = 'debug-chip';
        this._benchButton.textContent = 'Lancer';
        this._benchButton.addEventListener('click', () => this.runBenchmark());

        this._benchStatus = document.createElement('span');
        this._benchStatus.className = 'debug-status';
        this._benchStatus.textContent = 'chronomètre les 3 modèles sur GPU et processeur';

        benchGroup.append(this._benchButton, this._benchStatus);
        benchRow.appendChild(benchGroup);
        this.body.appendChild(benchRow);
    }

    _buildBench() {
        this._sectionTitle('RÉSULTATS DU BANC D\'ESSAI');
        this._benchBody = document.createElement('div');
        this._benchBody.className = 'debug-bench';
        this.body.appendChild(this._benchBody);

        const empty = document.createElement('div');
        empty.className = 'debug-row';
        empty.innerHTML = '<span class="debug-label">—</span>'
            + '<span class="debug-value">pas encore lancé</span>';
        this._benchBody.appendChild(empty);
    }

    _paint(force) {
        for (const row of this._rows) {
            let text;
            let level = '';
            try {
                const result = row.get();
                text = typeof result === 'string' ? result : result.text;
                level = typeof result === 'string' ? '' : (result.level || '');
            } catch (error) {
                text = '—';
            }

            if (force || row.element.textContent !== text) row.element.textContent = text;
            row.line.dataset.level = level;
        }

        const inputs = this.engine.inputs;

        for (const [value, button] of Object.entries(this._delegateButtons)) {
            const active = String(inputs._delegateOverride) === value;
            button.classList.toggle('is-on', active);
        }

        const state = {
            hand: inputs.enableHands, pose: inputs.enablePose, face: inputs.enableFace
        };
        for (const kind of KINDS) {
            this._detectorButtons[kind].classList.toggle('is-on', state[kind]);
        }

        this._mirrorButton.disabled = !inputs.kinect;
        this._mirrorButton.classList.toggle('is-on', !!inputs.kinect?.mirror);
    }

    async _copy(button) {
        const lines = ['JARVIS — diagnostic', new Date().toLocaleString('fr-FR'), ''];

        for (const section of this._sections()) {
            lines.push(`[${section.title}]`);
            for (const row of section.rows) {
                let text;
                try {
                    const result = row.get();
                    text = typeof result === 'string' ? result : result.text;
                } catch (error) {
                    text = '—';
                }
                lines.push(`  ${row.label} : ${text}`);
            }
            lines.push('');
        }

        if (this._bench) {
            lines.push('[BANC D\'ESSAI]');
            for (const kind of KINDS) {
                lines.push(`  ${LABELS[kind]} : `
                    + this._benchLine(this._bench.GPU?.[kind], this._bench.CPU?.[kind]));
            }
            lines.push('');
        }

        const original = button.textContent;
        try {
            await navigator.clipboard.writeText(lines.join('\n'));
            button.textContent = 'Copié';
        } catch (error) {
            // Presse-papiers refusé (contexte non sécurisé, permission) :
            // la console reste un chemin de repli toujours disponible.
            console.log(lines.join('\n'));
            button.textContent = 'Voir console';
        }
        setTimeout(() => { button.textContent = original; }, 1600);
    }

    /**
     * Définition des lignes. Une seule source pour l'affichage et pour la
     * copie : impossible qu'ils divergent.
     */
    _sections() {
        const inputs = () => this.engine.inputs;
        const diag = () => this.engine.inputs.diagnostics;

        const profil = () => this.engine.profil || {};
        const ms = (v) => (v > 0 ? `${v.toFixed(1)} ms` : '—');

        return [
            {
                // OÙ PART LE TEMPS D'UNE IMAGE.
                //
                // Trois phases et leur total, en moyenne glissante, plus le
                // pire cas depuis l'ouverture de la page. À 60 images par
                // seconde il reste 16,7 ms par image ; à 30, 33 ms. La phase
                // qui s'en approche est celle qui limite la borne, et c'est
                // la seule façon de le savoir depuis la machine qui joue.
                title: 'BUDGET D\'IMAGE',
                rows: [
                    {
                        label: 'image entière',
                        get: () => {
                            const p = profil();
                            const total = p.image || 0;
                            const budget = total > 0 ? 1000 / total : 0;
                            return {
                                text: `${ms(total)} · ${budget.toFixed(0)} i/s au mieux`,
                                state: total > 33 ? 'bad' : total > 16.7 ? 'warn' : 'good'
                            };
                        }
                    },
                    {
                        label: 'entrée (capteur, curseur)',
                        get: () => ms(profil().entree)
                    },
                    { label: 'logique du jeu', get: () => ms(profil().maj) },
                    {
                        label: 'dessin',
                        get: () => {
                            const p = profil();
                            return {
                                text: ms(p.dessin),
                                state: p.dessin > 12 ? 'warn' : 'good'
                            };
                        }
                    },
                    {
                        // LA LIGNE QUI DÉSIGNE LE COUPABLE.
                        //
                        // Les appels du canvas 2D sont ASYNCHRONES : ils
                        // partent dans la file du GPU, et `performance.now()`
                        // rend la main avant que le GPU n'ait peint. Le total
                        // ci-dessus ne compte donc que le travail du fil
                        // principal, et il peut rester petit pendant que la
                        // borne rame.
                        //
                        // D'où cette comparaison, qui tranche : l'écart entre
                        // le temps réel d'une image et le travail mesuré. S'il
                        // est faible, le temps part dans le JavaScript et c'est
                        // à corriger dans le code ; s'il est gros, il part dans
                        // le GPU — compositing, remplissage, flous — et aucune
                        // optimisation de logique n'y changera rien.
                        label: 'dont messages du pont',
                        get: () => {
                            const c = this.engine.inputs.kinect?.coutHorsBoucle?.();
                            if (!c) return '—';
                            return { text: `${c.messages.toFixed(1)} ms par seconde`,
                                state: c.messages > 200 ? 'bad' : c.messages > 60 ? 'warn' : 'good' };
                        }
                    },
                    {
                        label: 'dont attente décodage couleur',
                        get: () => {
                            const c = this.engine.inputs.kinect?.coutHorsBoucle?.();
                            if (!c) return '—';
                            return { text: `${c.decodage.toFixed(1)} ms par seconde`,
                                state: c.decodage > 200 ? 'bad' : c.decodage > 60 ? 'warn' : 'good' };
                        }
                    },
                    {
                        label: 'hors boucle (GPU, compositing)',
                        get: () => {
                            const p = profil();
                            const total = p.image || 0;
                            // L'intervalle MESURE, et non 1000 divise par un
                            // compteur d'images lui-meme fonde sur un `dt`
                            // plafonne : ce calcul-la rendait toujours 50 ms.
                            const reel = p.reel || 0;
                            if (!reel || !total) return '—';
                            const dehors = reel - total;
                            return {
                                text: `${ms(Math.max(0, dehors))} sur ${ms(reel)} `
                                    + `(${((dehors / reel) * 100).toFixed(0)} %)`,
                                state: dehors > reel * 0.6 ? 'bad'
                                    : dehors > reel * 0.35 ? 'warn' : 'good'
                            };
                        }
                    },
                    {
                        label: 'pire image vue',
                        get: () => {
                            const p = profil();
                            return `${ms(p.imagePire)} (entrée ${ms(p.entreePire)} · `
                                + `jeu ${ms(p.majPire)} · dessin ${ms(p.dessinPire)})`;
                        }
                    }
                ]
            },
            {
                title: 'MACHINE',
                rows: [
                    {
                        label: 'Carte graphique',
                        get: () => {
                            const name = diag().renderer;
                            if (!name) return 'inconnue';
                            return SOFTWARE_RENDERER.test(name)
                                ? { text: `${name} — rendu LOGICIEL`, level: 'warn' }
                                : name;
                        }
                    },
                    {
                        label: 'Délégué actif',
                        get: () => {
                            const asked = diag().delegateAsked || '—';
                            return inputs()._delegateOverride
                                ? `${asked} (imposé)`
                                : `${asked} (détecté)`;
                        }
                    },
                    {
                        label: 'Source d\'entrée',
                        get: () => {
                            const mode = inputs().mode;
                            if (mode === 'kinect') {
                                const kinect = inputs().kinect;
                                const rate = kinect ? `${kinect.messageCount} messages reçus` : '—';
                                return kinect?.available
                                    ? `Kinect · pont local · ${rate}`
                                    : { text: `Kinect · pont MUET · ${rate}`, level: 'bad' };
                            }
                            if (mode === 'vision') return 'webcam + MediaPipe';
                            return { text: 'souris / clavier', level: 'warn' };
                        }
                    },
                    {
                        label: 'Miroir Kinect',
                        get: () => {
                            const kinect = inputs().kinect;
                            if (!kinect) return '—';
                            return kinect.mirror ? 'inversé (touche K)' : 'normal (touche K pour inverser)';
                        }
                    },
                    {
                        label: 'Chemin d\'inférence',
                        get: () => {
                            // En mode Kinect, aucune inférence n'a lieu dans
                            // le navigateur : afficher « worker » laisserait
                            // croire le contraire.
                            if (inputs().mode === 'kinect') return 'aucune — le capteur s\'en charge';

                            return inputs().backend === 'worker'
                                ? 'worker (hors thread principal)'
                                : { text: 'thread principal (bloque le rendu)', level: 'warn' };
                        }
                    }
                ]
            },
            {
                title: 'MODÈLES CHARGÉS',
                rows: KINDS.map((kind) => ({
                    label: LABELS[kind],
                    get: () => {
                        const model = diag().models[kind];
                        if (!model) return 'non chargé';

                        const source = /^https?:\/\/(cdn|storage)/.test(model.source) ? 'CDN' : 'local';
                        const text = `${model.delegate} · ${source} · ${Math.round(model.loadMs)} ms`;
                        return model.tries > 1 ? { text: `${text} · ${model.tries} essais`, level: 'warn' } : text;
                    }
                }))
            },
            {
                title: 'CAMÉRA',
                rows: [
                    {
                        label: 'Demandée',
                        get: () => `${inputs()._cameraSize.width}×${inputs()._cameraSize.height}`
                    },
                    {
                        label: 'Obtenue',
                        get: () => {
                            const actual = diag().cameraActual;
                            if (!actual) return '—';

                            const asked = inputs()._cameraSize;
                            const text = `${actual.width}×${actual.height}`
                                + (actual.frameRate ? ` @ ${Math.round(actual.frameRate)} fps` : '');

                            // Plus de pixels que demandé : on décode dans le
                            // vide, et ça se paie sur une machine modeste.
                            return actual.width > asked.width
                                ? { text: `${text} — plus large que demandé`, level: 'warn' }
                                : text;
                        }
                    }
                ]
            },
            {
                title: 'ANALYSE',
                rows: [
                    {
                        label: 'Détecteurs actifs',
                        get: () => {
                            const active = [
                                inputs().enableHands && 'mains',
                                inputs().enablePose && 'pose',
                                inputs().enableFace && 'visage'
                            ].filter(Boolean);
                            return active.length ? active.join(' + ') : 'aucun';
                        }
                    },
                    {
                        label: 'Résolution',
                        get: () => `${inputs()._analysis.width}×${inputs()._analysis.height}`
                    },
                    {
                        label: 'Débit visé',
                        get: () => `${inputs()._maxFps}/s`
                    },
                    {
                        label: 'Débit mesuré',
                        get: () => {
                            const rate = diag().analysesPerSec;
                            const text = `${rate.toFixed(1)}/s`;
                            if (inputs().mode !== 'vision') return '—';
                            if (rate < 5) return { text: `${text} — très bas`, level: 'bad' };
                            if (rate < inputs()._maxFps * 0.5) return { text, level: 'warn' };
                            return text;
                        }
                    },
                    ...KINDS.map((kind) => ({
                        label: `Coût ${LABELS[kind].toLowerCase()}`,
                        get: () => {
                            const diagnostics = diag();
                            if (diagnostics.samples[kind] === 0) return '—';

                            const ms = diagnostics.cost[kind];
                            const text = `${ms.toFixed(0)} ms (${diagnostics.samples[kind]} analyses)`;
                            if (ms > 120) return { text: `${text} — très lourd`, level: 'bad' };
                            if (ms > 60) return { text, level: 'warn' };
                            return text;
                        }
                    })),
                    {
                        label: 'Analyses évitées',
                        get: () => `${inputs().skippedFrames} (image figée)`
                    }
                ]
            },
            {
                title: 'QUALITÉ & RENDU',
                rows: [
                    {
                        label: 'Palier',
                        get: () => this.engine.quality.label
                    },
                    {
                        label: 'Baisses abandonnées',
                        get: () => {
                            const abandoned = this.engine.quality.abandoned;
                            if (abandoned.length === 0) return 'aucune';

                            // Dégrader n'a rien donné : le goulot n'est pas
                            // dans la vision, inutile de chercher plus bas.
                            return {
                                text: `${abandoned.join(', ')} — le goulot est ailleurs`,
                                level: 'warn'
                            };
                        }
                    },
                    {
                        label: 'Images par seconde',
                        get: () => {
                            const fps = this.engine.stats.fps;
                            const text = `${fps}`;
                            if (fps > 0 && fps < 30) return { text: `${text} — saccade`, level: 'bad' };
                            if (fps > 0 && fps < 50) return { text, level: 'warn' };
                            return text;
                        }
                    },
                    {
                        label: 'Avertissements',
                        get: () => {
                            const warnings = diag().warnings;
                            if (warnings.length === 0) return 'aucun';
                            return { text: warnings.join(' | '), level: 'warn' };
                        }
                    }
                ]
            }
        ];
    }
}

const KINDS = ['hand', 'pose', 'face'];
const LABELS = { hand: 'Mains', pose: 'Pose', face: 'Visage' };

/** Analyses à accumuler avant qu'une moyenne de banc d'essai veuille dire quelque chose. */
const BENCH_SAMPLES = 8;

/**
 * Au-delà, on conclut à la lenteur plutôt que d'attendre indéfiniment.
 * Généreux à dessein : une inférence sur GPU faible dépasse la seconde,
 * et la première de toutes paie en plus la compilation des shaders.
 */
const BENCH_TIMEOUT = 25000;

/** Temps laissé au worker pour prendre en compte le détecteur demandé. */
const SETTLE_MS = 1500;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Noms de « cartes graphiques » qui sont en réalité du rendu logiciel. */
const SOFTWARE_RENDERER = /swiftshader|llvmpipe|softpipe|basic render|software/i;
