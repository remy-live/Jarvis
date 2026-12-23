/**
 * LE RETOUR VIDÉO DE LA BORNE EN MODE KINECT
 *
 * « Pour les jeux branche aussi la caméra de la Kinect car on voit rien
 * sinon de où on est. »
 *
 * Deux choses à tenir, et la seconde n'est pas une affaire d'allure :
 *
 *  1. Le retour doit être AFFICHÉ. `setCameraMode` le masquait dans tous
 *     les modes sauf « vision », au motif qu'un rectangle noir n'apporte
 *     rien — vrai tant que le capteur ne fournissait pas d'image.
 *
 *  2. Il ne doit PAS être miroité, à la différence de la webcam. L'image
 *     du capteur s'accorde déjà au curseur tel que la borne le calcule.
 *     Mesuré sur la mire du faux pont, dont une tache blanche suit la
 *     main : 19 px d'écart sans miroir, 333 px avec, sur 960 px de large.
 *
 * Exige le faux pont.
 */
async function loadPlaywright() {
    for (const spec of [process.env.PLAYWRIGHT_PATH, 'playwright',
                        '/opt/node-tools/node_modules/playwright/index.js']) {
        if (!spec) continue;
        try { return (await import(spec)).default ?? (await import(spec)); } catch { /* suivant */ }
    }
    throw new Error('playwright introuvable');
}

const { chromium } = await loadPlaywright();
const BASE = process.env.BASE_URL || 'http://localhost:8123';

const navigateur = await chromium.launch({ args: ['--no-sandbox'] });
const page = await navigateur.newPage({ viewport: { width: 1280, height: 800 } });
const erreurs = [];
page.on('pageerror', (e) => erreurs.push(e.message));

await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.jarvis?.inputs?.isReady, null, { timeout: 90000 });

const mode = await page.evaluate(() => window.jarvis.inputs.mode);
if (mode !== 'kinect') throw new Error(`mode ${mode} : lancez le faux pont`);
console.log('✓ borne en mode Kinect');

// Le flux couleur appartient maintenant à KinectInput, et doit emprunter le
// MÊME nom d'hôte que le squelette : le pont déclare « localhost » et
// HttpListener refuse un hôte non déclaré.
await page.waitForFunction(() => Boolean(window.jarvis.inputs.kinect?.colorImage),
    null, { timeout: 20000 });
console.log('✓ image couleur du capteur reçue');

// Le retour n'est affiché qu'en partie.
const jeu = await page.evaluate(() => {
    const jeux = window.jarvis.engine.registry.getPlayable();
    const choix = jeux.find((g) => g.id !== 'menu_holo') || jeux[0];
    window.jarvis.engine.loadGame(choix.id);
    return choix.id;
});
await page.evaluate(() => { window.jarvis.inputs.drawOverlays = false; });
await page.waitForTimeout(4000);

const releve = await page.evaluate(() => {
    const i = window.jarvis.inputs;
    const c = i.feedbackCanvas;
    if (getComputedStyle(c).display === 'none') return { cache: true };

    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let somme = 0; let sx = 0; let sy = 0; let nb = 0;
    let gauche = 0; let droite = 0;
    for (let y = 0; y < c.height; y++) {
        for (let x = 0; x < c.width; x++) {
            const k = (y * c.width + x) * 4;
            somme += (d[k] + d[k + 1] + d[k + 2]) / 3;
            // Bande repère de la mire : ambrée, sur le bord GAUCHE de
            // l'image telle que le pont l'envoie.
            if (d[k] > 170 && d[k + 1] > 140 && d[k + 2] < 130) {
                if (x < c.width * 0.08) gauche++;
                else if (x > c.width * 0.92) droite++;
            }
            // Tache qui suit la main : blanche.
            if (d[k] > 200 && d[k + 1] > 200 && d[k + 2] > 200) { sx += x; sy += y; nb++; }
        }
    }
    const j = i.players?.[0];
    return {
        luminosite: somme / (c.width * c.height),
        tache: nb > 50 ? { x: sx / nb, y: sy / nb } : null,
        bande: { gauche, droite },
        curseur: j?.detected && Number.isFinite(j.x) ? { x: j.x, y: j.y } : null,
        c: { w: c.width, h: c.height },
        v: { w: window.jarvis.display.virtW, h: window.jarvis.display.virtH }
    };
});

if (releve.cache) throw new Error('le retour vidéo reste masqué en mode Kinect');
console.log(`✓ retour affiché en jeu (${jeu})`);

if (releve.luminosite < 6) {
    throw new Error(`retour quasi noir (${releve.luminosite.toFixed(0)}/255) : rien n'est dessiné`);
}
console.log(`✓ image dessinée (luminosité ${releve.luminosite.toFixed(0)}/255)`);

if (releve.bande.droite > releve.bande.gauche) {
    throw new Error("la bande repère du pont apparaît à droite : l'image est miroitée");
}
console.log('✓ image non miroitée, comme le curseur');

if (!releve.tache) throw new Error('tache de la main introuvable dans le retour');
if (!releve.curseur) throw new Error('aucun curseur à comparer');

const cx = releve.curseur.x / releve.v.w * releve.c.w;
const cy = releve.curseur.y / releve.v.h * releve.c.h;
const ecart = Math.hypot(releve.tache.x - cx, releve.tache.y - cy);
const limite = releve.c.w * 0.08;
if (ecart > limite) {
    throw new Error(`le curseur tombe à ${ecart.toFixed(0)} px de la main visible `
        + `(limite ${limite.toFixed(0)}) : le joueur ne vise pas là où il se voit`);
}
console.log(`✓ le curseur tombe sur la main visible (${ecart.toFixed(0)} px d'écart)`);

// --- Le miroir suit le réglage de la source, il n'est pas figé ---
// La touche K bascule `kinect.mirror`, ce qui retourne le curseur et le
// squelette. L'image doit suivre, sinon tout vise à l'opposé.
await page.evaluate(() => { window.jarvis.inputs.kinect.mirror = false; });
await page.waitForTimeout(1500);

const apresBascule = await page.evaluate(() => {
    const c = window.jarvis.inputs.feedbackCanvas;
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let gauche = 0; let droite = 0;
    for (let y = 0; y < c.height; y++) {
        for (let x = 0; x < c.width; x++) {
            const k = (y * c.width + x) * 4;
            if (d[k] > 170 && d[k + 1] > 140 && d[k + 2] < 130) {
                if (x < c.width * 0.08) gauche++;
                else if (x > c.width * 0.92) droite++;
            }
        }
    }
    return { gauche, droite };
});
if (apresBascule.droite <= apresBascule.gauche) {
    throw new Error("miroir du capteur inversé : l'image ne suit pas, "
        + 'le curseur viserait à l\'opposé');
}
console.log("✓ l'image suit le miroir du capteur quand il bascule");
await page.evaluate(() => { window.jarvis.inputs.kinect.mirror = true; });

// --- L'image de fond n'est étirée qu'une fois par image reçue ---
// « Ce qui fait ramer, c'est aussi l'image de fond, mais fort visiblement. »
// Le pont couleur envoie neuf images par seconde et le jeu en affiche
// cinquante : la même image était étirée en plein écran cinq fois de suite.
const etirements = await page.evaluate(async () => {
    const inputs = window.jarvis.inputs;
    inputs.setCameraMode('fullscreen');
    const ctx = inputs.feedbackCtx;
    let compte = 0;
    const vrai = ctx.drawImage.bind(ctx);
    ctx.drawImage = (...a) => { compte++; return vrai(...a); };

    const avant = inputs.kinect?.colorFrames ?? 0;
    const t0 = performance.now();
    let images = 0;
    await new Promise((res) => {
        const boucle = () => {
            images++;
            if (performance.now() - t0 > 3000) return res();
            requestAnimationFrame(boucle);
        };
        requestAnimationFrame(boucle);
    });
    ctx.drawImage = vrai;
    return { compte, images, recues: (inputs.kinect?.colorFrames ?? 0) - avant };
});

if (!etirements.images || !etirements.recues) {
    throw new Error('ni image de jeu ni image couleur pendant la mesure');
}
// Une marge : le fantôme, un changement de taille ou le tout premier passage
// ajoutent quelques étirements légitimes.
if (etirements.compte > etirements.recues + 10) {
    throw new Error(`${etirements.compte} étirements plein écran pour seulement `
        + `${etirements.recues} images reçues en ${etirements.images} images de jeu : `
        + 'la même image est réétirée pour rien');
}
console.log(`✓ fond étiré ${etirements.compte} fois pour ${etirements.recues} images `
    + `reçues (${etirements.images} images de jeu)`);

if (erreurs.length) throw new Error(`erreurs console : ${erreurs.join(' · ')}`);
console.log('\n✅ TOUT PASSE');
await navigateur.close();
