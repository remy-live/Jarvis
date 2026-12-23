/**
 * COMPTEUR DE PERFORMANCE (touche F)
 *
 * Affiche FPS, temps d'une frame et coût de l'analyse IA. Pratique pour
 * savoir si un ralentissement vient du jeu ou de la vision par ordinateur.
 * Désactivé, il ne coûte strictement rien : `render()` sort tout de suite.
 */
export class Stats {
    /** @param {import('./Engine.js').Engine} engine */
    constructor(engine) {
        this.engine = engine;
        this.visible = false;

        this.fps = 0;
        this._frames = 0;
        this._accumulator = 0;
        this._frameMs = 0;
    }

    toggle() {
        this.visible = !this.visible;
    }

    render(ctx, dt) {
        // LA CADENCE SE MESURE A L'HORLOGE, PAS SUR `dt`.
        //
        // `dt` est plafonné a `maxDelta` — 1/20 de seconde — pour qu'un
        // a-coup ne fasse pas sauter la logique des jeux. Diviser le nombre
        // d'images par la somme de ces `dt` donnait donc EXACTEMENT 20 des
        // que les images passaient sous le plafond, que la borne tourne a 15,
        // a 10 ou a 5. Deux rapports de la borne ont ainsi annoncé « 20 i/s »
        // et « 50,0 ms » au dixième près, et j'en ai conclu a tort que le
        // compositeur saturait : le chiffre était une constante déguisée.
        //
        // `performance.now()` ne connaît aucun plafond.
        this._frames++;
        const maintenant = performance.now();
        const ecoule = this._horodatage ? (maintenant - this._horodatage) / 1000 : dt;
        this._horodatage = maintenant;
        this._accumulator += ecoule;
        this._frameMs = this._frameMs * 0.9 + ecoule * 1000 * 0.1;

        if (this._accumulator >= 0.5) {
            this.fps = Math.round(this._frames / this._accumulator);
            this._frames = 0;
            this._accumulator = 0;
        }

        if (!this.visible) return;

        const inputs = this.engine.inputs;
        const lines = [`${this.fps} FPS  ·  ${this._frameMs.toFixed(1)} ms/frame`];

        if (inputs.mode === 'vision') {
            // Une analyse bloque la page pendant sa durée : c'est le premier
            // chiffre à regarder quand ça saccade.
            const cost = inputs.lastInferenceMs;
            const rate = cost > 0 ? Math.min(1000 / Math.max(cost, 1), 1000 / inputs._detectionBudget) : 0;
            const where = inputs.backend === 'worker' ? 'worker' : 'thread principal';
            lines.push(`analyse ${cost.toFixed(0)} ms (${where})  ·  ${rate.toFixed(1)}/s  ·  ${inputs.trackedPlayers} joueur(s)`);
            lines.push(`mains ${inputs.enableHands ? 'on' : 'off'} · pose ${inputs.enablePose ? 'on' : 'off'} · visage ${inputs.enableFace ? 'on' : 'off'}`);
            lines.push(`qualité ${this.engine.quality.label}  ·  analyse ${inputs._analysis.width}×${inputs._analysis.height}  ·  caméra ${inputs._cameraSize.width}×${inputs._cameraSize.height}`);
            if (inputs.skippedFrames > 0) lines.push(`${inputs.skippedFrames} analyses évitées (image figée)`);
            if (inputs.modelSource === 'cdn') lines.push('modèles : CDN (npm run setup pour les avoir en local)');
        } else {
            lines.push('IA désactivée · entrées souris / clavier');
        }

        ctx.save();
        ctx.font = "500 12px ui-monospace, 'SFMono-Regular', Menlo, monospace";
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';

        const width = Math.max(...lines.map((line) => ctx.measureText(line).width)) + 24;
        const height = lines.length * 18 + 20;
        const x = 20;
        const y = window.innerHeight - height - 20;

        ctx.fillStyle = 'rgba(8, 11, 15, 0.82)';
        ctx.beginPath();
        ctx.roundRect(x, y, width, height, 10);
        ctx.fill();

        ctx.strokeStyle = 'rgba(148, 163, 184, 0.25)';
        ctx.lineWidth = 1;
        ctx.stroke();

        lines.forEach((line, i) => {
            ctx.fillStyle = i === 0 ? '#e2e8f0' : 'rgba(226, 232, 240, 0.6)';
            ctx.fillText(line, x + 12, y + 10 + i * 18);
        });
        ctx.restore();
    }
}
