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

// Chaque changement de délégué reconstruit le worker et recharge tous les
// modèles actifs : mesurer avec les trois en ligne, c'est six chargements au
// lieu de deux. L'étalonnage doit donc n'en garder qu'un, puis tout rendre.
const allegement = await page.evaluate(async () => {
    const i = window.jarvis.inputs;
    i.setActiveTrackers({ hands: true, face: true, pose: true });
    const vus = [];
    const vrai = i.setDelegate.bind(i);
    i.setDelegate = async (d) => {
        vus.push({ face: i.enableFace, pose: i.enablePose });
        return vrai(d);
    };
    i.forgetDelegate();
    await i.calibrateDelegate({ samples: 2 });
    i.setDelegate = vrai;
    return { vus, apres: { face: i.enableFace, pose: i.enablePose } };
});
if (allegement.vus.some((v) => v.face || v.pose)) {
    throw new Error('l\'étalonnage a gardé des modèles inutiles en ligne : '
        + JSON.stringify(allegement.vus));
}
if (!allegement.apres.face || !allegement.apres.pose) {
    throw new Error('les détecteurs n\'ont pas été rendus après la mesure');
}
console.log(`✓ étalonnage allégé (${allegement.vus.length} changements, `
    + 'visage et pose éteints puis rendus)');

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

// Le laboratoire ouvre deux flux vers le pont. Sans pont, les rouvrir
// toutes les trois secondes remplit la console de centaines d'échecs et
// masque tout le reste — c'est ce qui rendait la page illisible. L'attente
// doit s'espacer. (Le pont est arrêté pendant cette phase du lanceur.)
const labo = await contexte.newPage();
let echecsPont = 0;
labo.on('console', (m) => { if (/8181/.test(m.text())) echecsPont++; });
labo.on('pageerror', () => {});
await labo.goto(`${BASE}/labo.html`, { waitUntil: 'domcontentloaded' });
await labo.waitForTimeout(20000);
if (echecsPont > 12) {
    throw new Error(`${echecsPont} échecs de connexion en 20 s : la page martèle encore`);
}
console.log(`✓ flux du pont espacés (${echecsPont} échecs en 20 s, pas une centaine)`);
await labo.close();

console.log('\n✅ TOUT PASSE');
await navigateur.close();
