/**
 * PREMIER TEST DU HARNAIS
 *
 * Vérifie le panneau de diagnostic (touche I) de bout en bout : il s'ouvre,
 * se remplit de valeurs réelles, se copie, se referme, et la page ne lâche
 * aucune erreur au passage.
 *
 * Playwright n'est pas une dépendance du projet — la borne n'en a aucune.
 * Installez-le à côté pour lancer les tests :
 *
 *     npm install --no-save playwright
 *     node scripts/serve.mjs 8123 &
 *     node tests/debug-panel.mjs
 *
 * La caméra est simulée par Chromium (`--use-fake-device-for-media-stream`) :
 * une mire animée, suffisante pour que tout le pipeline de vision tourne.
 */

const URL = process.env.JARVIS_URL || 'http://localhost:8123/';

// Playwright peut venir du projet, d'une installation globale, ou d'un
// chemin explicite. On essaie dans cet ordre plutôt que d'imposer l'un.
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
    throw new Error(
        'Playwright introuvable. Installez-le : npm install --no-save playwright'
    );
}

const chromium = await loadPlaywright();

const browser = await chromium.launch({
    args: [
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
        '--autoplay-policy=no-user-gesture-required'
    ]
});

const context = await browser.newContext({
    permissions: ['camera', 'clipboard-read', 'clipboard-write'],
    viewport: { width: 1280, height: 800 }
});

const page = await context.newPage();
const errors = [];
page.on('pageerror', (event) => errors.push(String(event)));
page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });

const panneau = () => page.evaluate(() => document.getElementById('debug-panel').hidden);

try {
    await page.goto(URL, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.jarvis?.engine?.isRunning === true, { timeout: 90000 });

    const mode = await page.evaluate(() => window.jarvis.inputs.mode);
    console.log(`✓ borne démarrée (mode ${mode})`);

    // Laisser le temps d'accumuler de vraies mesures
    await page.waitForTimeout(9000);

    if (!await panneau()) throw new Error('le panneau devrait être fermé au démarrage');
    console.log('✓ fermé au démarrage');

    await page.keyboard.press('i');
    await page.waitForTimeout(600);
    if (await panneau()) throw new Error("la touche I n'ouvre pas le panneau");
    console.log('✓ touche I : ouvert');

    const lireTableau = () => page.evaluate(() => {
        const out = [];
        let section = '';
        for (const node of document.querySelectorAll('.debug-section, .debug-row')) {
            if (node.classList.contains('debug-section')) { section = node.textContent; continue; }
            out.push({
                section,
                label: node.querySelector('.debug-label').textContent,
                value: node.querySelector('.debug-value').textContent,
                level: node.dataset.level || ''
            });
        }
        return out;
    });

    let rows = await lireTableau();

    if (rows.length < 15) throw new Error(`seulement ${rows.length} lignes`);

    const vides = rows.filter((row) => !row.value.trim());
    if (vides.length) throw new Error(`lignes sans valeur : ${vides.map((v) => v.label).join(', ')}`);
    console.log(`✓ ${rows.length} lignes, toutes remplies`);

    let last = '';
    for (const row of rows) {
        if (row.section !== last) { console.log(`\n  [${row.section}]`); last = row.section; }
        console.log(`    ${row.label.padEnd(20)} ${row.value}${row.level ? `   <<< ${row.level}` : ''}`);
    }
    console.log('');

    if (mode === 'vision') {
        // Pendant l'étalonnage du délégué, la borne reconstruit son worker
        // et remet ses compteurs à zéro : le débit y est nul à juste titre.
        // Mesurer là n'apprendrait rien sur le régime normal.
        await page.waitForFunction(() => window.jarvis.inputs.rememberedDelegate() !== null,
            null, { timeout: 120000 }).catch(() => {});
        // Le débit n'est publié qu'au bout d'une fenêtre d'une seconde
        // d'inférences, et le panneau ne se repeint que quatre fois par
        // seconde : c'est l'AFFICHAGE qu'il faut attendre, pas la valeur
        // interne, sinon on lit un DOM vieux de deux cent cinquante
        // millisecondes et on accuse la borne d'un débit nul.
        await page.waitForFunction(() => {
            for (const node of document.querySelectorAll('.debug-row')) {
                if (node.querySelector('.debug-label')?.textContent === 'Débit mesuré') {
                    return parseFloat(node.querySelector('.debug-value').textContent) > 0;
                }
            }
            return false;
        }, null, { timeout: 90000 }).catch(() => {});
        rows = await lireTableau();

        const debit = rows.find((row) => row.label === 'Débit mesuré');
        if (!(parseFloat(debit.value) > 0)) throw new Error(`débit mesuré nul : "${debit.value}"`);
        console.log(`✓ débit mesuré non nul : ${debit.value}`);

        const couts = rows.filter((row) => row.label.startsWith('Coût') && row.value !== '—');
        if (couts.length === 0) throw new Error('aucun coût par détecteur relevé');
        console.log(`✓ coût relevé pour ${couts.length} détecteur(s)`);

        const charges = rows.filter(
            (row) => ['Mains', 'Pose', 'Visage'].includes(row.label) && row.value !== 'non chargé'
        );
        if (charges.length === 0) throw new Error('aucun modèle signalé comme chargé');
        console.log(`✓ ${charges.length} modèle(s) décrit(s)`);
    }

    await page.click('#debug-panel .debug-btn');
    await page.waitForTimeout(400);
    const copie = await page.evaluate(() => navigator.clipboard.readText().catch(() => ''));
    if (!copie.includes('JARVIS — diagnostic') || !copie.includes('[MACHINE]')) {
        throw new Error('le relevé copié est incomplet');
    }
    console.log(`✓ copie : ${copie.split('\n').length} lignes`);

    await page.keyboard.press('i');
    await page.waitForTimeout(300);
    if (!await panneau()) throw new Error('la touche I ne referme pas le panneau');
    console.log('✓ touche I : refermé');

    // MediaPipe écrit ses informations de démarrage sur la sortie d'erreur,
    // que Chromium classe en « error » : ce ne sont pas des pannes.
    const vraies = errors.filter(
        (error) => !/favicon|Download error|net::ERR_|XNNPACK|TensorFlow Lite|^INFO:/i.test(error)
    );
    if (vraies.length) {
        vraies.slice(0, 5).forEach((error) => console.log('   ⚠️ ' + error.slice(0, 200)));
        throw new Error(`${vraies.length} erreur(s) console`);
    }
    console.log('✓ aucune erreur console');

    console.log('\n✅ TOUT PASSE');
} finally {
    await browser.close();
}
