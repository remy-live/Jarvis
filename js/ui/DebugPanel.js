/**
 * PANNEAU DE DIAGNOSTIC (touche I)
 *
 * Le compteur de la touche F répond à « est-ce que ça rame ». Celui-ci
 * répond à « pourquoi », ce qui demande d'autres chiffres :
 *
 *   - le délégué RÉELLEMENT obtenu, pas celui qu'on a demandé. Le worker
 *     se rabat en cascade quand le GPU est refusé, et personne ne le
 *     savait : une borne pouvait tourner sur le processeur en croyant
 *     utiliser la carte graphique, ou l'inverse.
 *   - le coût PAR détecteur. Les trois s'alternent et n'ont pas le même
 *     prix — un maillage facial vaut plusieurs mains. Une moyenne unique
 *     les confond et désigne le mauvais coupable.
 *   - le débit MESURÉ, pas déduit. Entre le cadencement, les images
 *     sautées et les analyses évitées, la théorie et la réalité divergent,
 *     et c'est l'écart qui renseigne.
 *
 * Tout est copiable d'un bouton : sur une borne qu'on débogue à distance,
 * un relevé collé vaut mieux qu'une description.
 */
export class DebugPanel {
    /** @param {import('../core/Engine.js').Engine} engine */
    constructor(engine) {
        this.engine = engine;
        this.visible = false;
        this._lastPaint = 0;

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

    // ----------------------------------------------------------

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

        for (const section of this._sections()) {
            const title = document.createElement('div');
            title.className = 'debug-section';
            title.textContent = section.title;
            this.body.appendChild(title);

            for (const row of section.rows) {
                const line = document.createElement('div');
                line.className = 'debug-row';

                const label = document.createElement('span');
                label.className = 'debug-label';
                label.textContent = row.label;

                const value = document.createElement('span');
                value.className = 'debug-value';

                line.append(label, value);
                this.body.appendChild(line);

                this._rows.push({ ...row, element: value, line });
            }
        }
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
    }

    async _copy(button) {
        const lines = ['JARVIS — diagnostic', new Date().toLocaleString('fr-FR'), ''];

        let current = null;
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

        const original = button.textContent;
        try {
            await navigator.clipboard.writeText(lines.join('\n'));
            button.textContent = 'Copié';
        } catch (error) {
            // Clipboard refusé (contexte non sécurisé, permission) :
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

        return [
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
                        label: 'Délégué demandé',
                        get: () => diag().delegateAsked || '—'
                    },
                    {
                        label: 'Chemin d\'inférence',
                        get: () => inputs().backend === 'worker'
                            ? 'worker (hors thread principal)'
                            : { text: 'thread principal (bloque le rendu)', level: 'warn' }
                    }
                ]
            },
            {
                title: 'MODÈLES CHARGÉS',
                rows: ['hand', 'pose', 'face'].map((kind) => ({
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
                    ...['hand', 'pose', 'face'].map((kind) => ({
                        label: `Coût ${LABELS[kind].toLowerCase()}`,
                        get: () => {
                            const diagnostics = diag();
                            if (diagnostics.samples[kind] === 0) return '—';

                            const ms = diagnostics.cost[kind];
                            const text = `${ms.toFixed(0)} ms`;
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

const LABELS = { hand: 'Mains', pose: 'Pose', face: 'Visage' };

/** Noms de « cartes graphiques » qui sont en réalité du rendu logiciel. */
const SOFTWARE_RENDERER = /swiftshader|llvmpipe|softpipe|basic render|software/i;
