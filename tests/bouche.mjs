/**
 * LA BOUCHE OUVERTE NE DOIT PAS PAPILLONNER
 *
 * « Le mange-noisette a du mal à voir la bouche ouverte et la bouche
 * fermée. »
 *
 * La Kinect ne mesure pas l'écartement des lèvres : elle répond oui, non,
 * peut-être ou inconnu, et son avis change d'une image à l'autre autour du
 * seuil. Les jeux, eux, lisent une géométrie — Noisettes compare l'écart
 * des points 13 et 14 à la hauteur du visage — et ce sont ces points que
 * la source pose d'après le verdict. Un avis qui papillonne devient donc
 * une bouche qui s'ouvre et se ferme toute seule.
 *
 * L'épreuve exige deux choses à la fois, car l'une sans l'autre ne vaut
 * rien : que l'état soit STABLE, et qu'il SUIVE toujours le capteur. Un
 * filtre trop collant donnerait zéro bascule en restant ouvert en
 * permanence — c'est précisément le défaut qu'une première version de ce
 * correctif a produit, et que cette épreuve a révélé.
 *
 * Exige le faux pont avec BOUCHE_VACILLANTE=1.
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

await page.evaluate(() => window.jarvis.engine.loadGame('game_nuts'));
await page.waitForFunction(() => window.jarvis.inputs.players?.[0]?.face?.raw,
    null, { timeout: 20000 });
console.log('✓ Noisettes en cours, visage reçu');

const releve = await page.evaluate(async () => {
    const avis = {};
    const etats = [];
    let bascules = 0; let precedent = null; let imagesNeuves = 0; let dernierX = null;

    for (let i = 0; i < 600; i++) {
        const trame = window.jarvis.inputs.kinect?.bodies?.[0]?.face;
        if (trame) avis[trame.mouthOpen] = (avis[trame.mouthOpen] || 0) + 1;

        const etat = window.jarvis.engine.currentState;
        if (typeof etat?.isOpen === 'boolean') {
            if (precedent !== null && etat.isOpen !== precedent) bascules++;
            precedent = etat.isOpen;
            etats.push(etat.isOpen);
        }

        // Combien d'images ont réellement été produites : sans affichage, le
        // navigateur en donne peu, et compter des relevés immobiles ferait
        // passer un état figé pour un état stable.
        const p13 = window.jarvis.inputs.players?.[0]?.face?.raw?.[13];
        if (p13 && p13.x !== dernierX) { imagesNeuves++; dernierX = p13.x; }

        await new Promise((r) => setTimeout(r, 20));
    }

    return {
        avis, bascules, imagesNeuves,
        releves: etats.length,
        ouvertes: etats.filter(Boolean).length
    };
});

if (releve.imagesNeuves < 200) {
    throw new Error(`${releve.imagesNeuves} images neuves seulement : rien ne bouge`);
}
if (!releve.avis.no || !releve.avis.yes || !releve.avis.maybe) {
    throw new Error(`le pont ne fait pas vaciller son avis : ${JSON.stringify(releve.avis)} `
        + '— lancez-le avec BOUCHE_VACILLANTE=1');
}
console.log(`✓ avis du pont bien vacillant : ${JSON.stringify(releve.avis)}`);

// --- 1. Stable ---
if (releve.bascules > 25) {
    throw new Error(`${releve.bascules} bascules sur ${releve.releves} relevés : `
        + 'la bouche papillonne');
}
console.log(`✓ état stable (${releve.bascules} bascules sur ${releve.releves} relevés)`);

// --- 2. ET fidèle : ni bloqué ouvert, ni bloqué fermé ---
const part = releve.ouvertes / releve.releves;
if (part > 0.75) {
    throw new Error(`bouche ouverte ${(part * 100).toFixed(0)} % du temps : `
        + "le filtre est trop collant, il ne suit plus le capteur");
}
if (part < 0.05) {
    throw new Error(`bouche ouverte ${(part * 100).toFixed(0)} % du temps : `
        + 'le filtre ne laisse plus rien passer');
}
console.log(`✓ et fidèle au capteur (ouverte ${(part * 100).toFixed(0)} % du temps)`);

// --- 3. Le masque tient pendant un trou, SANS valider quoi que ce soit ---
// Mesure sur la borne : 42 trous en cent secondes, le plus long 2119 ms,
// quand le pont n'en retient que 400. Au-dela, plus aucun point n'arrivait et
// le masque disparaissait — « les points verts du visage clignotent ».
// Exige le faux pont avec VISAGE_INTERMITTENT=1.
const retenue = await page.evaluate(async () => {
    let bascules = 0; let present = null; let absentes = 0; let total = 0;
    let ouverteSurRetenu = 0; let retenus = 0;

    for (let i = 0; i < 700; i++) {
        const masque = Boolean(window.jarvis.inputs.players[0]?.face?.raw);
        const trame = window.jarvis.inputs.kinect?.bodies?.[0]?.face;
        total++;
        if (!masque) absentes++;
        if (present !== null && masque !== present) bascules++;
        present = masque;

        // Masque affiche alors que le pont n'envoie plus rien : c'est la
        // retenue. Elle ne doit JAMAIS annoncer la bouche ouverte, sans quoi
        // deux secondes d'un oui perime feraient gober des noisettes.
        if (masque && !trame) {
            retenus++;
            if (window.jarvis.engine.currentState?.isOpen) ouverteSurRetenu++;
        }
        await new Promise((r) => setTimeout(r, 20));
    }
    return { bascules, absentes, total, ouverteSurRetenu, retenus };
});

if (!retenue.retenus) {
    throw new Error('aucune image retenue : le pont ne perd jamais le visage '
        + '— lancez-le avec VISAGE_INTERMITTENT=1');
}
if (retenue.absentes > retenue.total * 0.05) {
    throw new Error(`masque absent ${retenue.absentes}/${retenue.total} relevés : `
        + 'il clignote encore');
}
console.log(`✓ le masque tient pendant les trous `
    + `(${retenue.bascules} bascules, ${retenue.retenus} images retenues)`);

if (retenue.ouverteSurRetenu > retenue.retenus * 0.05) {
    throw new Error(`bouche ouverte sur ${retenue.ouverteSurRetenu} des `
        + `${retenue.retenus} images retenues : un masque périmé valide une action`);
}
console.log(`✓ et ne valide rien : bouche ouverte sur `
    + `${retenue.ouverteSurRetenu} image(s) retenue(s) sur ${retenue.retenus}`);

if (erreurs.length) throw new Error(`erreurs console : ${erreurs.join(' · ')}`);
console.log('\n✅ TOUT PASSE');
await navigateur.close();
