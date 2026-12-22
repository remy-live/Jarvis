/**
 * ÉTALONNAGE DU DÉLÉGUÉ
 *
 * « auto » reposait sur une règle : garder le GPU sauf si WebGL est émulé.
 * Cette règle se trompe — sur la borne, le GPU est deux à six fois plus lent
 * que le processeur, et aucun indice ne l'annonce. Ce test vérifie que la
 * borne tranche par la mesure, retient le verdict, et ne le remesure pas.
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

const navigateur = await chromium.launch({
    args: [
        '--no-sandbox',
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream'
    ]
});
// Un seul contexte : le verdict se retient dans le stockage local, donc les
// deux pages doivent le partager comme le feraient deux lancements.
const contexte = await navigateur.newContext({ permissions: ['camera'] });

const page = await contexte.newPage();
const journal = [];
page.on('console', (m) => { if (/Délégué retenu/i.test(m.text())) journal.push(m.text()); });

await page.goto(BASE, { waitUntil: 'domcontentloaded' });
// `mode` vaut « fallback » tant que l'initialisation n'a pas abouti :
// attendre sa simple présence le lirait au milieu du démarrage.
await page.waitForFunction(() => window.jarvis?.inputs?.isReady, null, { timeout: 90000 });

const mode = await page.evaluate(() => window.jarvis.inputs.mode);
if (mode !== 'vision') {
    const raison = await page.evaluate(() => window.jarvis.inputs.fallbackReason
        || window.jarvis.inputs.diagnostics.warnings.join(' / ') || 'sans raison enregistrée');
    throw new Error(`mode ${mode} : ${raison}`);
}

await page.waitForFunction(() => window.jarvis.inputs.rememberedDelegate() !== null,
    null, { timeout: 90000 });

const retenu = await page.evaluate(() => window.jarvis.inputs.rememberedDelegate());
if (!retenu?.delegate) throw new Error('aucun délégué retenu après la mesure');
if (retenu.gpu === null && retenu.cpu === null) throw new Error('verdict sans aucune mesure');
console.log(`✓ mesure effectuée (GPU ${retenu.gpu?.toFixed(0) ?? '—'} ms · `
    + `CPU ${retenu.cpu?.toFixed(0) ?? '—'} ms → ${retenu.delegate})`);

// Le verdict doit suivre les chiffres, et non une préférence écrite d'avance.
if (retenu.gpu !== null && retenu.cpu !== null) {
    const attendu = retenu.cpu < retenu.gpu ? 'CPU' : 'GPU';
    if (retenu.delegate !== attendu) {
        throw new Error(`verdict ${retenu.delegate} alors que ${attendu} est plus rapide`);
    }
    console.log('✓ le verdict suit les chiffres');
}

const actif = await page.evaluate(() => window.jarvis.inputs.diagnostics.delegateAsked);
if (actif !== retenu.delegate) throw new Error(`délégué actif ${actif} ≠ retenu ${retenu.delegate}`);
console.log('✓ le délégué actif est celui qui a été mesuré');

// --- Un démarrage suivant ne remesure pas ---
const page2 = await contexte.newPage();
const refait = [];
page2.on('console', (m) => { if (/Délégué retenu/i.test(m.text())) refait.push(m.text()); });

const depart = Date.now();
await page2.goto(BASE, { waitUntil: 'domcontentloaded' });
await page2.waitForFunction(() => window.jarvis?.inputs?.isReady, null, { timeout: 90000 });
await page2.waitForTimeout(2500);

if (refait.length) throw new Error('la mesure a été refaite alors qu\'elle était retenue');
const reutilise = await page2.evaluate(() => window.jarvis.inputs.diagnostics.delegateAsked);
if (reutilise !== retenu.delegate) {
    throw new Error(`second démarrage sur ${reutilise} au lieu du ${retenu.delegate} retenu`);
}
console.log(`✓ verdict réutilisé sans remesure (${((Date.now() - depart) / 1000).toFixed(1)} s)`);

console.log('\n✅ TOUT PASSE');
await navigateur.close();
