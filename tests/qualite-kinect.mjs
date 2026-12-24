/**
 * SOUS KINECT AUSSI, LA QUALITE DOIT BAISSER.
 *
 * « Palier : elevee (auto) · Baisses abandonnees : aucune », affiche par la
 * borne a DOUZE images par seconde. Le module ne tournait qu'en mode vision,
 * au motif que ses leviers n'ont pas prise ailleurs. Deux d'entre eux n'en
 * ont pas, en effet ; mais la largeur du retour camera — donc de l'image de
 * fond, que le capteur alimente comme la webcam — en a toute une.
 *
 * On nourrit le module d'une cadence basse, et des que le palier baisse on
 * simule que CELA A SERVI : sinon il rend la qualite et abandonne, ce qui est
 * son role et non un defaut.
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
await page.goto('http://localhost:8123/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.jarvis?.inputs?.isReady, null, { timeout: 90000 });
await page.evaluate(() => window.jarvis.engine.loadGame('bubble_pop'));
await page.waitForTimeout(1200);

const r = await page.evaluate(async () => {
    const q = window.jarvis.engine.quality;
    const i = window.jarvis.inputs;
    i.setCameraMode('fullscreen');
    const src = await (await fetch('/js/core/Quality.js')).text();
    const avant = { verrouLeve: src.includes('pilotable'), auto: q.auto,
        memeInputs: q.inputs === i, modeVuParQualite: q.inputs?.mode, mode: i.mode, palier: q.current.name, niveau: q.level,
        largeur: i.feedbackCanvas.width, max: i._feedbackMaxWidth };

    // Douze images par seconde, aucune analyse : le regime de la borne.
    // Des que le palier baisse, on simule que CELA A SERVI — sinon le module
    // rend la qualite et abandonne, ce qui est son role.
    let baisseVue = 0;
    for (let k = 0; k < 4000; k++) {
        const cadence = q.level > 0 ? 34 : 12;
        if (q.level > 0 && !baisseVue) baisseVue = k;
        q.update(1 / Math.max(cadence, 1), cadence, 0);
    }
    await new Promise((res) => requestAnimationFrame(res));
    await new Promise((res) => requestAnimationFrame(res));

    const interne = { since: q._since, cooldown: q._cooldown, badTime: q._badTime,
        abandons: [...(q._giveUp || [])], check: q._check,
        plainte: q._complaint ? q._complaint(12, 0) : 'pas de methode' };
    return { interne, avant, apres: { palier: q.current.name, niveau: q.level,
        largeur: i.feedbackCanvas.width, max: i._feedbackMaxWidth,
        abandons: q.abandoned, baisseVue } };
});
console.log(JSON.stringify(r.avant)); console.log(JSON.stringify(r.interne));
console.log(`avant : palier « ${r.avant.palier} » · fond ${r.avant.largeur} px (max ${r.avant.max})`);
console.log(`apres : palier « ${r.apres.palier} » · fond ${r.apres.largeur} px (max ${r.apres.max})`);
console.log(`abandons : ${r.apres.abandons || 'aucun'}`);
if (r.avant.mode !== 'kinect') {
    throw new Error(`epreuve sans valeur : mode ${r.avant.mode} au lieu de kinect`);
}
if (!(r.apres.niveau > r.avant.niveau)) {
    throw new Error(`le palier n a pas baisse : toujours « ${r.apres.palier} » `
        + 'apres une longue cadence basse sous Kinect');
}
if (!(r.apres.largeur < r.avant.largeur)) {
    throw new Error(`le palier a baisse mais l image de fond fait toujours `
        + `${r.apres.largeur} px : le levier qui compte n a pas suivi`);
}
console.log(`✓ palier « ${r.avant.palier} » → « ${r.apres.palier} », `
    + `fond ${r.avant.largeur} → ${r.apres.largeur} px`);
console.log('\n✅ TOUT PASSE');
await n.close();
