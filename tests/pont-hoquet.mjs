/**
 * UN PONT QUI A DES TROUS NE DOIT RIEN FAIRE CLIGNOTER.
 *
 * « Ca marque pont Kinect absent ; ca saute en fait. »
 *
 * Deux delais se confondaient en un seul. Rendre la main au clavier n'a de
 * sens que si le pont est VRAIMENT parti ; un trou passager se traite en
 * effacant le corps perime, ce qui fait disparaitre le squelette sans
 * toucher a la source. Confondus, le moindre trou faisait basculer la source
 * puis revenir — un aller-retour visible, pire que le gel qu'il corrigeait.
 *
 * Le faux pont se tait ici une seconde sur quatre, socket ouverte.
 * On exige : aucune bascule, aucun bandeau, et pas de squelette fige.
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
const page = await n.newPage({ viewport: { width: 1280, height: 720 } });
const avis = [];
await page.exposeFunction('__noterAvis', (t) => avis.push(t));
await page.goto('http://localhost:8123/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.jarvis?.engine?.header, null, { timeout: 90000 });
await page.evaluate(() => {
    const h = window.jarvis.engine.header;
    const vrai = h.flashNotice.bind(h);
    h.flashNotice = (t) => { window.__noterAvis(t); return vrai(t); };
    window.__sources = new Set();
    window.__gele = 0;
    let precedent = null;
    setInterval(() => {
        const i = window.jarvis.inputs;
        window.__sources.add(i.players?.[0]?.type || 'none');
        // Un squelette identique a l image precedente, c est un gel.
        const pl = i.players?.[0]?.poseLandmarks;
        const signe = pl ? `${pl[0]?.x?.toFixed(4)}|${pl[15]?.x?.toFixed(4)}` : null;
        if (signe && signe === precedent) window.__gele++;
        precedent = signe;
    }, 50);
});
await page.evaluate(() => window.jarvis.engine.loadGame('pose_statue'));
await page.waitForTimeout(16000);
const r = await page.evaluate(() => ({
    sources: [...window.__sources], gels: window.__gele,
    mode: window.jarvis.inputs.mode
}));
console.log(`sources vues : ${r.sources.join(', ')} · mode ${r.mode}`);
console.log(`images ou le squelette etait identique a la precedente : ${r.gels}`);
console.log(`avis affiches : ${avis.length ? avis.join(' | ') : '(aucun)'}`);
const stable = !r.sources.includes('virtual') && avis.length === 0;
if (!stable) {
    throw new Error(`la borne saute : sources ${r.sources.join(', ')}`
        + ` · avis ${avis.join(' | ') || 'aucun'}`);
}
if (!r.sources.includes('kinect')) {
    throw new Error('le capteur n a jamais rendu de corps : epreuve sans valeur');
}
// Un demi-seconde de peremption a trente images par seconde, echantillonnee
// toutes les 50 ms, laisse une poignee d images identiques par trou. Au-dela,
// le squelette se fige vraiment.
if (r.gels > 40) {
    throw new Error(`${r.gels} images ou le squelette etait identique a la `
        + 'precedente : il se fige au lieu de disparaitre');
}
console.log(`✓ aucun changement de source, aucun bandeau (${r.gels} images identiques)`);
console.log('\n✅ TOUT PASSE');
await n.close();
