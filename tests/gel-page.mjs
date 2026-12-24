/**
 * UN GEL DE LA PAGE NE DOIT PAS FAIRE ACCUSER LE PONT.
 *
 * « L'image s'est freeze puis j'ai eu le message pont absent. » Le gel precede
 * l'accusation et il en est la cause : pendant un blocage du fil principal
 * aucun message n'est traite, l'horodatage du dernier message vieillit, et la
 * reprise lit un pont « absent » alors qu'il n'a jamais cesse d'emettre.
 *
 * Huit secondes de fil principal bloque, soit plus que le delai de bascule.
 * On exige que la source reste le capteur et qu'aucun bandeau ne s'affiche.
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
});
await page.evaluate(() => {
    window.__traces = [];
    const k = window.jarvis.inputs.kinect;
    const vrai = k.pardonnerGel.bind(k);
    k.pardonnerGel = (ms) => { window.__traces.push(`pardon ${Math.round(ms)}`); return vrai(ms); };
    const desc = Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(k), 'available');
    Object.defineProperty(k, 'available', { get() {
        const v = desc.get.call(this);
        if (!v) window.__traces.push(`absent (dernier message il y a `
            + `${Math.round(performance.now() - this.lastMessageAt)} ms)`);
        return v;
    } });
});
await page.evaluate(() => window.jarvis.engine.loadGame('pose_statue'));
await page.waitForTimeout(2500);

// Huit secondes de fil principal bloque : plus que le delai de bascule.
await page.evaluate(() => {
    const t = performance.now();
    while (performance.now() - t < 8000) { /* la page est gelee */ }
});
await page.waitForTimeout(2500);
const r = await page.evaluate(() => ({
    type: window.jarvis.inputs.players[0]?.type,
    dispo: window.jarvis.inputs.kinect?.available,
    mode: window.jarvis.inputs.mode
}));
console.log(`apres 8 s de gel : source ${r.type} · pont dispo ${r.dispo} · mode ${r.mode}`);
console.log(`avis : ${avis.length ? avis.join(' | ') : '(aucun)'}`);
console.log('traces : ' + (await page.evaluate(() => window.__traces.slice(0, 6).join(' · ')) || 'aucune'));
if (avis.length) {
    throw new Error(`un gel de la page a fait accuser le pont : ${avis.join(' | ')}`);
}
if (r.type !== 'kinect') {
    throw new Error(`la source est passee a « ${r.type} » apres un simple gel`);
}
console.log('✓ apres 8 s de gel, la source reste le capteur et rien ne s affiche');
console.log('\n✅ TOUT PASSE');
await n.close();
