/**
 * JOUEUR FANTÔME
 *
 * « Permet un joueur fantôme. »
 *
 * Il existait — touche G — et se déclenchait bien, y compris sous Kinect.
 * Mais il était décalé d'une demi-largeur d'écran, donc INVISIBLE dès que
 * le joueur occupait la moitié droite, et ses points de squelette étaient
 * partagés par référence avec le joueur 1 : un jeu de posture voyait deux
 * joueurs au même endroit.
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
if (await page.evaluate(() => window.jarvis.inputs.mode) !== 'kinect') {
    throw new Error('lancez le faux pont');
}

// Un jeu de POSTURE : c'est là que le partage des points se voyait.
await page.evaluate(() => window.jarvis.engine.loadGame('pose_statue'));
await page.waitForFunction(() => window.jarvis.inputs.players?.[0]?.poseLandmarks,
    null, { timeout: 20000 });
console.log('✓ jeu de posture en cours, squelette reçu');

const seul = await page.evaluate(() => window.jarvis.inputs.players[1]?.detected);
if (seul) throw new Error('un second joueur est détecté avant le fantôme');

await page.keyboard.press('g');
await page.waitForFunction(() => window.jarvis.inputs.players?.[1]?.detected,
    null, { timeout: 10000 }).catch(() => {
        throw new Error('la touche G ne crée pas de second joueur');
    });
console.log('✓ G crée un second joueur');

// --- Toujours à l'écran, et jamais confondu avec le joueur 1 ---
const releve = await page.evaluate(async () => {
    const i = window.jarvis.inputs;
    let horsEcran = 0; let confondu = 0; let vus = 0; let pireEcart = 0;
    let memeTableau = 0; let pointsDecales = 0; let pointsVus = 0;

    for (let n = 0; n < 60; n++) {
        const [p1, p2] = i.players;
        if (p1?.detected && p2?.detected) {
            vus++;
            if (p2.x < 0 || p2.x > window.jarvis.display.virtW) horsEcran++;
            if (Math.abs(p2.x - p1.x) < 2 && Math.abs(p1.x - window.jarvis.display.virtW / 2) > 20) {
                confondu++;
            }
            pireEcart = Math.max(pireEcart, Math.abs(p2.x - p1.x));

            const a = p1.poseLandmarks;
            const b = p2.poseLandmarks;
            if (a && b) {
                pointsVus++;
                if (a === b) memeTableau++;
                // Le point 0 doit être le symétrique : x2 = 1 - x1.
                else if (Math.abs(b[0].x - (1 - a[0].x)) < 0.01) pointsDecales++;
            }
        }
        await new Promise((r) => setTimeout(r, 40));
    }
    return { horsEcran, confondu, vus, pireEcart, memeTableau, pointsDecales, pointsVus,
             largeur: window.jarvis.display.virtW };
});

if (releve.vus < 20) throw new Error(`${releve.vus} relevés seulement`);
if (releve.horsEcran) {
    throw new Error(`le fantôme sort de l'écran ${releve.horsEcran} fois sur ${releve.vus}`);
}
console.log(`✓ le fantôme reste à l'écran (${releve.vus} relevés, `
    + `écart max ${releve.pireEcart.toFixed(0)} px sur ${releve.largeur})`);

if (!releve.pointsVus) throw new Error('aucun squelette de fantôme à comparer');
if (releve.memeTableau) {
    throw new Error(`le fantôme partage le squelette du joueur 1 `
        + `(${releve.memeTableau} fois) : deux joueurs au même endroit`);
}
if (releve.pointsDecales < releve.pointsVus * 0.9) {
    throw new Error(`squelette du fantôme non symétrique `
        + `(${releve.pointsDecales}/${releve.pointsVus})`);
}
console.log(`✓ son squelette est le symétrique, pas une référence partagée `
    + `(${releve.pointsDecales}/${releve.pointsVus})`);

// --- G le retire ---
await page.keyboard.press('g');
await page.waitForFunction(() => window.jarvis.inputs.players?.[1]?.detected !== true,
    null, { timeout: 10000 }).catch(() => { throw new Error('G ne retire pas le fantôme'); });
console.log('✓ G le retire');

if (erreurs.length) throw new Error(`erreurs console : ${erreurs.join(' · ')}`);
console.log('\n✅ TOUT PASSE');
await navigateur.close();
