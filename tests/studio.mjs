/**
 * ZONE DE TEST KINECT, DE BOUT EN BOUT
 *
 * Vérifie que bridge/studio.html reçoit les trois flux, les décode, dessine
 * quelque chose, et remplit ses tableaux. Aucun capteur requis.
 *
 *     npm install --no-save playwright
 *     node scripts/serve.mjs 8123 &
 *     node tests/fake-bridge.mjs 8181 &
 *     node tests/studio.mjs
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
const URL = (process.env.JARVIS_URL || 'http://localhost:8123/') + 'bridge/studio.html';

const browser = await chromium.launch();
const context = await browser.newContext({
    permissions: ['clipboard-read', 'clipboard-write'],
    viewport: { width: 1280, height: 900 }
});
const page = await context.newPage();

const errors = [];
page.on('pageerror', (event) => errors.push(String(event)));
page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });

/** Un canevas a-t-il reçu autre chose que du vide ? */
const painted = (selector) => page.evaluate((sel) => {
    const canvas = document.querySelector(sel);
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let lit = 0;
    for (let i = 0; i < data.length; i += 4) {
        if (data[i] > 12 || data[i + 1] > 12 || data[i + 2] > 12) lit++;
    }
    return lit / (data.length / 4);
}, selector);

try {
    await page.goto(URL, { waitUntil: 'domcontentloaded' });

    // Deux cycles de rafraîchissement, pour que les débits soient mesurés
    await page.waitForTimeout(3500);

    const etat = await page.textContent('#etat');
    if (!etat.includes('pont actif')) throw new Error(`état : « ${etat} »`);
    console.log(`✓ ${etat.trim()}`);

    const flux = await page.$$eval('#t-flux tr', (rows) => rows.map((row) => {
        const cells = row.querySelectorAll('td');
        return { label: cells[0].textContent, valeur: cells[1].textContent };
    }));
    for (const ligne of flux) console.log(`    ${ligne.label.padEnd(18)} ${ligne.valeur}`);

    for (const nom of ['Squelettes', 'Couleur', 'Profondeur']) {
        const ligne = flux.find((f) => f.label === nom);
        if (!ligne || ligne.valeur.includes('aucun')) throw new Error(`flux ${nom} absent`);
    }
    console.log('✓ les trois flux arrivent');

    const partCouleur = await painted('#vue-couleur');
    if (partCouleur < 0.3) throw new Error(`canevas couleur quasi vide (${(partCouleur * 100).toFixed(0)} %)`);
    console.log(`✓ image couleur décodée et dessinée (${(partCouleur * 100).toFixed(0)} % de pixels éclairés)`);

    const partProfondeur = await painted('#vue-profondeur');
    if (partProfondeur < 0.1) throw new Error(`canevas profondeur vide (${(partProfondeur * 100).toFixed(0)} %)`);
    console.log(`✓ profondeur décodée et dessinée (${(partProfondeur * 100).toFixed(0)} %)`);

    const corps = await page.$$eval('#t-corps tr', (rows) => Object.fromEntries(
        rows.map((row) => {
            const cells = row.querySelectorAll('td');
            return [cells[0].textContent, cells[1].textContent];
        })
    ));
    if (corps['Corps suivis'] !== '1') throw new Error(`corps suivis : ${corps['Corps suivis']}`);
    if (!corps['Articulations'].startsWith('25')) throw new Error(`articulations : ${corps['Articulations']}`);
    console.log(`✓ corps décrit (${corps['Articulations']}, à ${corps['Distance']})`);

    const mains = await page.$$eval('#t-mains tr', (rows) => Object.fromEntries(
        rows.map((row) => {
            const cells = row.querySelectorAll('td');
            return [cells[0].textContent, cells[1].textContent];
        })
    ));

    for (const cote of ['Main gauche', 'Main droite']) {
        const valeur = mains[cote] || '';
        if (!/open|closed|lasso/.test(valeur)) {
            throw new Error(`${cote} inexploitable : « ${valeur} »`);
        }
        // La confiance doit accompagner l'état, pas le remplacer
        if (!/confiance (high|low)/.test(valeur)) {
            throw new Error(`${cote} sans confiance : « ${valeur} »`);
        }
    }
    console.log(`✓ mains : ${mains['Main gauche']} · ${mains['Main droite']}`);

    const etatVisage = mains['Visage détecté'] || '';
    if (!etatVisage.startsWith('oui')) throw new Error(`visage non détecté : « ${etatVisage} »`);

    // Le faux pont laisse un cinquième des images sans convergence : la page
    // doit les compter comme maintenues, et non les perdre.
    const part = Number((etatVisage.match(/(\d+) %/) || [])[1]);
    if (!Number.isFinite(part)) throw new Error(`part des images maintenues absente : « ${etatVisage} »`);
    if (part < 5 || part > 50) throw new Error(`part invraisemblable : ${part} %`);
    console.log(`✓ trous du moteur comptés (${part} % d'images maintenues)`);
    const expressions = ['Bouche ouverte', 'Œil gauche fermé', 'Œil droit fermé',
                         'Sourire', 'Regard détourné'];
    for (const nom of expressions) {
        if (!/^(yes|no|maybe|unknown)$/.test(mains[nom] || '')) {
            throw new Error(`${nom} : « ${mains[nom]} »`);
        }
    }
    console.log(`✓ visage : ${expressions.map((n) => `${n.split(' ')[0]}=${mains[n]}`).join(' ')}`);

    const joints = await page.$$eval('#t-joints tr', (rows) => rows.length);
    if (joints < 9) throw new Error(`${joints} articulations clés`);
    console.log(`✓ ${joints} articulations clés chiffrées`);

    // --- Le miroir change bien quelque chose ---
    const avant = await page.evaluate(() => {
        const c = document.querySelector('#vue-couleur');
        return c.getContext('2d').getImageData(4, c.height / 2, 1, 1).data[0];
    });
    await page.click('#btn-miroir');
    await page.waitForTimeout(500);
    const apres = await page.evaluate(() => {
        const c = document.querySelector('#vue-couleur');
        return c.getContext('2d').getImageData(4, c.height / 2, 1, 1).data[0];
    });
    if (Math.abs(avant - apres) < 40) {
        throw new Error(`le miroir ne change rien au bord gauche (${avant} puis ${apres})`);
    }
    console.log(`✓ miroir effectif (bord gauche ${avant} → ${apres})`);

    await page.click('#btn-copier');
    await page.waitForTimeout(400);
    const copie = await page.evaluate(() => navigator.clipboard.readText().catch(() => ''));
    if (!copie.includes('[ARTICULATIONS]')) throw new Error('le relevé copié est incomplet');
    console.log(`✓ relevé copié (${copie.split('\n').length} lignes)`);

    const vraies = errors.filter((error) => !/favicon|net::ERR_|Download error/i.test(error));
    if (vraies.length) {
        vraies.slice(0, 5).forEach((error) => console.log('   ⚠️ ' + error.slice(0, 200)));
        throw new Error(`${vraies.length} erreur(s) console`);
    }
    console.log('✓ aucune erreur console');

    console.log('\n✅ TOUT PASSE');
} finally {
    await browser.close();
}
