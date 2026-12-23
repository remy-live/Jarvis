import * as THREE from 'three';

/**
 * AFFICHAGE
 *
 * Empile quatre couches :
 *   1. #background-picture : fond CSS
 *   2. #three-canvas       : rendu 3D (Three.js)
 *   3. #layer-2d           : éléments DOM/CSS (masques, menus HTML)
 *   4. #ui-canvas          : rendu 2D (HUD, jeux canvas)
 */
export class Display {
    constructor() {
        this.threeCanvas = document.getElementById('three-canvas');
        this.uiCanvas = document.getElementById('ui-canvas');
        this.ctx = this.uiCanvas.getContext('2d');
        this.gameLayer = document.getElementById('layer-2d');
        this.bgLayer = document.getElementById('background-picture');

        this.feedbackCanvas = document.getElementById('feedback-canvas');
        this.feedbackCtx = this.feedbackCanvas.getContext('2d');

        // --- Three.js ---
        this.scene = new THREE.Scene();
        this.camera = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.1, 1000);
        this.camera.position.z = 5;

        // ANTIALIASING COUPÉ : CHROME LUI-MÊME LE DÉCONSEILLE ICI.
        //
        // Le chrome://gpu de la borne porte deux contournements appliqués
        // d'office à son iGPU : « On Intel GPUs MSAA performance is not
        // acceptable » (msaa_is_slow) et « 8x MSAA for WebGL contexts is slow
        // on Win Intel » (max_msaa_sample_count_4). Demander l'antialiasing
        // sur un canvas plein écran, c'est donc payer un tampon multiéchantillé
        // que le pilote traite mal — et deux jeux sur dix-sept seulement
        // dessinent en 3D.
        this.renderer = new THREE.WebGLRenderer({
            canvas: this.threeCanvas,
            antialias: false,
            alpha: true // indispensable : on voit la webcam derrière
        });
        // Au-delà de 2, le gain visuel est nul et le coût GPU double
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));

        /**
         * Le calque 3D n'existe que pour les jeux qui s'en servent.
         *
         * MESURE DE LA BORNE : 1,3 ms de travail mesuré pour 50 ms par image,
         * soit 97 % du temps hors de la boucle, AUCUN modèle charge et la
         * Kinect en source. Ce n'est ni la détection ni la logique : c'est la
         * composition de l'écran. Or ce canvas couvre tout l'écran, en
         * 2560×1440 sur un affichage a 300 %, et quinze jeux sur dix-sept n'y
         * produisent AUCUN appel de dessin — vérifié : `renderer.info` reste a
         * zéro. Le navigateur n'en compose pas moins un calque plein écran a
         * chaque image.
         */
        this.scene3dUtilisee = false;
        this.threeCanvas.style.display = 'none';

        this.virtW = 0;
        this.virtH = 0;
        this.onResize();

        this._onResize = () => this.onResize();
        window.addEventListener('resize', this._onResize);
    }

    setBackground(cssValue) {
        if (this.bgLayer) this.bgLayer.style.background = cssValue;
    }

    /** Remet l'affichage à zéro entre deux jeux (et libère la mémoire GPU). */
    reset() {
        for (let i = this.scene.children.length - 1; i >= 0; i--) {
            const object = this.scene.children[i];
            this.scene.remove(object);
            disposeObject(object);
        }

        this.camera = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.1, 1000);
        this.camera.position.z = 5;

        if (this.gameLayer) {
            this.gameLayer.innerHTML = '';
            this.gameLayer.removeAttribute('style');
        }

        // Certains jeux bidouillent le canvas UI : on le remet d'aplomb
        this.uiCanvas.removeAttribute('style');

        this.setBackground('radial-gradient(circle, #222 0%, #000 100%)');
        this.clear();
    }

    onResize() {
        const w = window.innerWidth;
        const h = window.innerHeight;

        this.renderer.setSize(w, h);
        if (this.camera.isPerspectiveCamera) {
            this.camera.aspect = w / h;
            this.camera.updateProjectionMatrix();
        } else if (this.camera.isOrthographicCamera) {
            // On conserve la hauteur visible et on élargit selon le ratio
            const halfHeight = (this.camera.top - this.camera.bottom) / 2;
            this.camera.left = -halfHeight * (w / h);
            this.camera.right = halfHeight * (w / h);
            this.camera.updateProjectionMatrix();
        }

        this.uiCanvas.width = w;
        this.uiCanvas.height = h;

        this.virtW = w;
        this.virtH = h;
    }

    /** Coordonnées normalisées (0..1) -> pixels écran. */
    toVirtual(x, y) {
        return { x: x * this.virtW, y: y * this.virtH };
    }

    /** Coordonnées normalisées (0..1) -> pixels de la vignette de debug. */
    toFeedback(x, y, canvas) {
        return { x: x * canvas.width, y: y * canvas.height };
    }

    /**
     * Début de frame : on efface le canvas 2D.
     * Sans ça, un jeu qui ne nettoie pas lui-même empile ses HUD
     * (le score d'avant reste visible sous le nouveau).
     */
    beginFrame() {
        this.ctx.clearRect(0, 0, this.virtW, this.virtH);
    }

    /**
     * Le jeu courant se sert-il de la scène 3D ?
     *
     * Appelé après `setup()`, quand le jeu a pose ses lumières et ses objets.
     * Un jeu qui n'en met aucun n'a pas besoin du calque, et le masquer
     * épargne au navigateur la composition d'une surface plein écran.
     */
    majCalque3d() {
        const utilisee = this.scene.children.length > 0;
        if (utilisee === this.scene3dUtilisee) return utilisee;
        this.scene3dUtilisee = utilisee;
        this.threeCanvas.style.display = utilisee ? '' : 'none';
        return utilisee;
    }

    /** Rendu 3D + nettoyage 2D (utilisé lors des changements de scène). */
    clear() {
        if (this.scene3dUtilisee) this.renderer.render(this.scene, this.camera);
        this.beginFrame();
    }

    /** Fin de frame (point d'accroche pour de futurs effets globaux). */
    done() {}

    dispose() {
        window.removeEventListener('resize', this._onResize);
        this.renderer.dispose();
    }
}

/** Libère récursivement géométries, matériaux et textures d'un objet 3D. */
function disposeObject(object) {
    object.traverse((child) => {
        if (child.geometry) child.geometry.dispose();

        const materials = Array.isArray(child.material) ? child.material : [child.material];
        for (const material of materials) {
            if (!material) continue;
            // Les textures ne sont pas libérées par material.dispose()
            for (const value of Object.values(material)) {
                if (value && value.isTexture) value.dispose();
            }
            material.dispose();
        }
    });
}
