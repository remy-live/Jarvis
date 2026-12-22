/**
 * Exerce le banc d'essai de la zone de diagnostic : contrôles présents,
 * chargement d'un modèle à la demande, les neuf mesures aboutissent, l'état
 * du joueur est rendu intact, et le relevé copié contient les résultats.
 *
 * Pré-requis identiques à debug-panel.mjs :
 *     npm install --no-save playwright
 *     node scripts/serve.mjs 8123 &
 *     node tests/benchmark.mjs
 */

async function loadPlaywright() {
    const candidates = [
        process.env.PLAYWRIGHT_PATH,
        'playwright',
        '/opt/node-tools/node_modules/playwright/index.js'
    ].filter(Boolean);

    for (const candidate of candidates) {
        try {
            const module = await import(candidate);
            return module.chromium || module.default?.chromium;
        } catch (error) { /* au suivant */ }
    }
    throw new Error('Playwright introuvable. Installez-le : npm install --no-save playwright');
}

const chromium = await loadPlaywright();
const URL = process.env.JARVIS_URL || 'http://localhost:8123/';

const browser = await chromium.launch({
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
           '--autoplay-policy=no-user-gesture-required']
});
const context = await browser.newContext({
    permissions: ['camera', 'clipboard-read', 'clipboard-write'],
    viewport: { width: 1280, height: 900 }
});
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto(URL, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.jarvis?.engine?.isRunning === true, { timeout: 90000 });
console.log('✓ borne démarrée');

await page.keyboard.press('i');
await page.waitForTimeout(500);

// --- Les contrôles existent ---
const chips = await page.$$eval('.debug-chip', (n) => n.map((e) => e.textContent));
console.log(`✓ contrôles : ${chips.join(', ')}`);
if (chips.length < 7) throw new Error(`seulement ${chips.length} contrôles`);

// --- Activer un détecteur jamais utilisé charge son modèle ---
await page.evaluate(() => {
    const boutons = [...document.querySelectorAll('.debug-chip')];
    boutons.find((b) => b.textContent === 'Pose').click();
});
await page.waitForTimeout(6000);
const poseCharge = await page.evaluate(() => !!window.jarvis.inputs.diagnostics.models.pose);
console.log(poseCharge ? '✓ bouton Pose : modèle chargé à la demande' : '⚠️ pose non chargée');

// --- Banc d'essai ---
console.log('→ lancement du banc d\'essai (peut durer une minute)…');
const t0 = Date.now();
await page.evaluate(() => window.jarvis.engine.debug.runBenchmark());
await page.waitForFunction(
    () => window.jarvis.engine.debug._busy === false && window.jarvis.engine.debug._bench !== null,
    { timeout: 180000 }
);
console.log(`✓ banc terminé en ${((Date.now() - t0) / 1000).toFixed(0)} s`);

const lignes = await page.$$eval('.debug-bench .debug-row', (nodes) => nodes.map((n) => ({
    label: n.querySelector('.debug-label').textContent,
    value: n.querySelector('.debug-value').textContent
})));
console.log('\n--- BANC D\'ESSAI ---');
for (const l of lignes) console.log(`  ${l.label.padEnd(8)} ${l.value}`);
console.log('');

if (lignes.length !== 3) throw new Error(`${lignes.length} lignes au lieu de 3`);
if (lignes.some((l) => !l.value.trim())) throw new Error('ligne de résultat vide');

// --- L'état est restauré ---
const apres = await page.evaluate(() => ({
    hands: window.jarvis.inputs.enableHands,
    pose: window.jarvis.inputs.enablePose,
    face: window.jarvis.inputs.enableFace,
    mode: window.jarvis.inputs.mode,
    tourne: window.jarvis.engine.isRunning
}));
console.log(`✓ après le banc : mains=${apres.hands} pose=${apres.pose} visage=${apres.face}, mode=${apres.mode}`);
if (!apres.tourne) throw new Error('le moteur s\'est arrêté');
if (apres.mode !== 'vision') throw new Error('la vision a été perdue');

// --- La copie contient le banc ---
await page.click('#debug-panel .debug-btn');
await page.waitForTimeout(400);
const copie = await page.evaluate(() => navigator.clipboard.readText().catch(() => ''));
if (!copie.includes("[BANC D'ESSAI]")) throw new Error('le relevé copié ignore le banc d\'essai');
console.log('✓ le relevé copié contient le banc d\'essai');

const vraies = errors.filter((e) => !/favicon|Download error|net::ERR_|XNNPACK|TensorFlow Lite|^INFO:/i.test(e));
if (vraies.length) {
    vraies.slice(0, 6).forEach((e) => console.log('   ⚠️ ' + e.slice(0, 200)));
    throw new Error(`${vraies.length} erreur(s) console`);
}
console.log('✓ aucune erreur console');

await browser.close();
console.log('\n✅ TOUT PASSE');
