/**
 * NOMMER CE QUI SE PASSE HORS DE LA BOUCLE, ET POUVOIR L'ETEINDRE.
 *
 * La borne mesure son image entiere a moins d'une milliseconde pendant que
 * l'image reelle en prend soixante : quatre-vingt-dix-neuf pour cent du temps
 * passe hors de la boucle de rendu. Deux postes y vivent cote JavaScript, dans
 * des gestionnaires d'evenements que la boucle ne traverse jamais.
 *
 * Et la touche « O » retire le calque du retour camera : c'est la seule facon
 * de departager le DESSIN dans ce canevas, que le reglage automatique a deja
 * innocente (« Baisses abandonnees : fps — le goulot est ailleurs »), de la
 * COMPOSITION du calque, qu'il n'a jamais touchee.
 */
async function lp() {
    for (const s of [process.env.PLAYWRIGHT_PATH, 'playwright',
                     '/opt/node-tools/node_modules/playwright/index.js']) {
        if (!s) continue;
        try { return (await import(s)).default ?? (await import(s)); } catch {}
    }
    throw new Error('playwright introuvable');
}
const { chromium } = await lp();
const n = await chromium.launch({ args: ['--no-sandbox'] });
const page = await n.newPage({ viewport: { width: 1920, height: 1080 } });
const erreurs = [];
page.on('pageerror', (e) => erreurs.push(e.message));
await page.goto('http://localhost:8123/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.jarvis?.inputs?.isReady, null, { timeout: 90000 });
await page.evaluate(() => window.jarvis.engine.loadGame('bubble_pop'));
await page.waitForTimeout(3000);

await page.evaluate(() => window.jarvis.inputs.kinect.coutHorsBoucle());
await page.waitForTimeout(2500);
const c = await page.evaluate(() => window.jarvis.inputs.kinect.coutHorsBoucle());
console.log(`messages du pont : ${c.messages.toFixed(1)} ms/s · `
    + `decodage couleur : ${c.decodage.toFixed(1)} ms/s`);

// La touche O doit retirer le calque et arreter d y dessiner.
const o = await page.evaluate(() => {
    const i = window.jarvis.inputs;
    const ctx = i.feedbackCtx;
    let dessins = 0;
    const vrai = ctx.drawImage.bind(ctx);
    ctx.drawImage = (...a) => { dessins++; return vrai(...a); };
    const eteint = i.toggleFond();
    return new Promise((res) => {
        setTimeout(() => {
            ctx.drawImage = vrai;
            res({ eteint, visibilite: i.feedbackCanvas.style.visibility, dessins });
        }, 1200);
    });
});
console.log(`touche O : eteint=${o.eteint} visibilite=« ${o.visibilite} » `
    + `dessins pendant 1,2 s = ${o.dessins}`);
if (erreurs.length) throw new Error(`erreurs console : ${erreurs.join(' · ')}`);
if (!(c.messages >= 0 && c.decodage >= 0)) {
    throw new Error('les deux postes hors boucle ne sont pas mesures');
}
if (!o.eteint || o.visibilite !== 'hidden') {
    throw new Error('la touche O ne retire pas le calque du retour camera');
}
if (o.dessins !== 0) {
    throw new Error(`${o.dessins} dessins dans un calque eteint : on paie `
        + 'encore pour une surface invisible');
}
console.log('✓ les deux postes hors boucle sont mesures, et la touche O '
    + 'retire le calque sans rien y dessiner');
console.log('\n✅ TOUT PASSE');
await n.close();
