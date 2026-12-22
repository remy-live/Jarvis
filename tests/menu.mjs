/**
 * MENU — pagination
 *
 * Vérifie que le menu tient en pages franches plutôt qu'en grille
 * défilante : aucune carte comprimée, aucun débordement, et une navigation
 * qui traverse les pages sans perdre la carte mise en avant.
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

// Caméra simulée par Chromium : sans elle l'amorçage s'arrête sur un écran
// d'attente qui intercepte les clics, et le menu reste inaccessible.
const navigateur = await chromium.launch({
    args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream']
});
const page = await navigateur.newPage({
    viewport: { width: 1440, height: 900 },
    permissions: ['camera']
});

const erreurs = [];
page.on('console', (m) => {
    // Le pont Kinect n'a pas à tourner pour ce test, et XNNPACK s'annonce
    // sur le canal d'erreur alors que c'est une information.
    const ignorable = /favicon|camera|getUserMedia|NotFound|8181|XNNPACK|WebSocket/i;
    if (m.type() === 'error' && !ignorable.test(m.text())) {
        erreurs.push(m.text());
    }
});

await page.goto(BASE, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.menu__grid .card', { timeout: 40000 });
await page.waitForSelector('#boot-screen', { state: 'detached', timeout: 40000 }).catch(() => {});

// --- Aucune carte comprimée, aucun débordement ---
const grille = await page.evaluate(() => {
    const grid = document.querySelector('.menu__grid');
    const cards = [...grid.querySelectorAll('.card')];
    return {
        cartes: cards.length,
        defile: grid.scrollHeight > grid.clientHeight + 2,
        hauteurMin: Math.min(...cards.map((c) => c.getBoundingClientRect().height)),
        largeurMin: Math.min(...cards.map((c) => c.getBoundingClientRect().width)),
        colonnes: new Set(cards.map((c) => Math.round(c.getBoundingClientRect().left))).size,
        pages: document.querySelectorAll('.pager__dot').length
    };
});

if (grille.defile) throw new Error('la grille défile encore : impossible à viser à la main levée');
if (grille.cartes > 12) throw new Error(`${grille.cartes} cartes sur une page, 12 au plus attendues`);
if (grille.hauteurMin < 100) throw new Error(`cartes comprimées : ${grille.hauteurMin.toFixed(0)} px de haut`);
if (grille.pages < 2) throw new Error(`${grille.pages} page(s) : le découpage en deux écrans n'a pas pris`);
console.log(`✓ page tenue sans défilement (${grille.cartes} cartes, ${grille.colonnes} colonnes, `
    + `${grille.hauteurMin.toFixed(0)}×${grille.largeurMin.toFixed(0)} px, ${grille.pages} pages)`);

// --- Les pastilles changent de page ---
const premiere = await page.$$eval('.menu__grid .card .card__name', (n) => n.map((e) => e.textContent));
await page.click('.pager__dot:nth-child(2)');
await page.waitForTimeout(250);
const seconde = await page.$$eval('.menu__grid .card .card__name', (n) => n.map((e) => e.textContent));

if (!seconde.length) throw new Error('la seconde page est vide');
if (premiere.some((nom) => seconde.includes(nom))) {
    throw new Error('les deux pages montrent les mêmes jeux');
}
console.log(`✓ pastilles effectives (${premiere.length} puis ${seconde.length} jeux, aucun doublon)`);

// --- La flèche revient, et la carte mise en avant suit ---
await page.click('.pager__arrow[data-step="-1"]');
await page.waitForTimeout(250);
const retour = await page.$$eval('.menu__grid .card .card__name', (n) => n.map((e) => e.textContent));
if (retour.join() !== premiere.join()) throw new Error('la flèche précédente ne ramène pas la première page');

const miseEnAvant = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.menu__grid .card')];
    return cards.findIndex((c) => c.classList.contains('is-focused'));
});
if (miseEnAvant < 0) throw new Error('aucune carte mise en avant après changement de page');
console.log(`✓ retour page 1, carte ${miseEnAvant + 1} mise en avant`);

// --- Une flèche au bord de la page fait basculer sur la suivante ---
// C'est le seul comportement qui compte ici : la navigation ne doit pas
// s'arrêter au bord de l'écran. On pose donc la mise en avant sur la
// dernière carte de la page plutôt que de compter les appuis, qui
// finiraient par boucler sur la liste entière.
const etat = async () => page.evaluate(() => ({
    page: [...document.querySelectorAll('.pager__dot')].findIndex((d) => d.classList.contains('is-active')),
    focus: [...document.querySelectorAll('.menu__grid .card')]
        .findIndex((c) => c.classList.contains('is-focused')),
    cartes: document.querySelectorAll('.menu__grid .card').length
}));

await page.evaluate(() => {
    const menu = window.jarvis.engine.currentState;
    menu.focusIndex = 11;          // dernière carte de la première page
    menu._renderGrid();
});
const avantBord = await etat();
if (avantBord.page !== 0 || avantBord.focus !== 11) {
    throw new Error(`position de départ inattendue : page ${avantBord.page + 1}, carte ${avantBord.focus + 1}`);
}

await page.keyboard.press('ArrowRight');
await page.waitForTimeout(250);
const franchi = await etat();
if (franchi.page !== 1) throw new Error(`la flèche n'a pas franchi le bord (page ${franchi.page + 1})`);
if (franchi.focus !== 0) throw new Error(`mise en avant sur la carte ${franchi.focus + 1} au lieu de la première`);
console.log(`✓ flèche franchit le bord (page 1 carte 12 → page 2 carte 1)`);

// --- Et le retour en arrière aussi ---
await page.keyboard.press('ArrowLeft');
await page.waitForTimeout(250);
const revenu = await etat();
if (revenu.page !== 0 || revenu.focus !== 11) {
    throw new Error(`retour manqué : page ${revenu.page + 1}, carte ${revenu.focus + 1}`);
}
console.log('✓ retour en arrière symétrique');

// --- Page suivante / précédente au clavier ---
await page.keyboard.press('PageDown');
await page.waitForTimeout(250);
if ((await etat()).page !== 1) throw new Error('PageDown sans effet');
await page.keyboard.press('PageUp');
await page.waitForTimeout(250);
if ((await etat()).page !== 0) throw new Error('PageUp sans effet');
console.log('✓ PageDown / PageUp changent de page');

// --- Le curseur gestuel connaît les nouvelles cibles ---
const cibles = await page.evaluate(() => document.querySelectorAll('.interactive').length);
if (!cibles || cibles < 10) throw new Error(`seulement ${cibles} cible(s) pointables`);
console.log(`✓ ${cibles} cibles pointables recensées`);

if (erreurs.length) throw new Error(`erreurs console :\n  ${erreurs.join('\n  ')}`);
console.log('✓ aucune erreur console');
console.log('\n✅ TOUT PASSE');

await navigateur.close();
