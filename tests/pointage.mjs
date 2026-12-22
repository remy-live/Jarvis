/**
 * POINTEUR ET VISAGE QUAND LA SOURCE DÉCROCHE
 *
 * Deux défauts vus sur la borne, invisibles tant que tout va bien :
 *
 *  - « Les ronds rouges sont parfois sur mes mains et parfois entre
 *    l'écart de mes mains. » La perte d'une main renvoyait le centre de
 *    l'écran, qui tombe pile entre deux bras écartés.
 *
 *  - « Les points du visage sautent vers la droite et reviennent. » Le
 *    pont maintient la dernière trame de visage pendant quatre cents
 *    millisecondes quand son moteur décroche ; figés, ces points laissent
 *    passer la tête puis la rattrapent d'un coup.
 *
 * Exige le faux pont avec MAINS_INTERMITTENTES=1.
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
    args: ['--no-sandbox', '--use-fake-ui-for-media-stream',
           '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required']
});
const page = await navigateur.newPage({ viewport: { width: 1280, height: 800 } });

await page.goto(`${BASE}/labo.html`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.labo?.inputs?.isReady, null, { timeout: 90000 });

const mode = await page.evaluate(() => window.labo.inputs.mode);
if (mode !== 'kinect') throw new Error(`mode ${mode} : lancez le faux pont`);

const releve = await page.evaluate(async () => {
    const l = window.labo;
    const pointeur = [];
    const visage = [];
    let perdues = 0; let maintenues = 0;

    for (let i = 0; i < 160; i++) {
        const j = l.inputs.players?.[0];
        if (j?.detected && Number.isFinite(j.x)) {
            pointeur.push({ x: j.x, y: j.y, frais: j.pointageFrais !== false });
            if (j.pointageFrais === false) perdues++;
        }
        // Écart entre le nez synthétisé et la tête du squelette : s'il reste
        // constant, le masque est bien collé à la tête.
        const nez = j?.face?.raw?.[1];
        const tete = j?.poseLandmarks?.[0];
        if (nez?.visibility > 0 && tete?.visibility > 0) {
            visage.push(Math.hypot(nez.x - tete.x, nez.y - tete.y));
        }
        if (l.inputs.kinect?.bodies?.[0]?.face?.fresh === false) maintenues++;
        await new Promise((r) => setTimeout(r, 40));
    }
    return { pointeur, visage, perdues, maintenues, largeur: l.display.virtW };
});

// --- 1. Le pointeur ne doit jamais se téléporter ---
if (releve.perdues < 5) {
    throw new Error(`seulement ${releve.perdues} images sans main : `
        + 'lancez le faux pont avec MAINS_INTERMITTENTES=1');
}
console.log(`✓ ${releve.perdues} images sans main sur ${releve.pointeur.length}`);

// Un saut au moment où la main SE PERD est le défaut à bannir. Un saut au
// moment où elle REVIENT n'en est pas un : la main a réellement bougé
// pendant son absence, et le pointeur doit bien la rejoindre.
const sauts = { suivi: 0, perte: 0, fige: 0, retour: 0 };
for (let i = 1; i < releve.pointeur.length; i++) {
    const a = releve.pointeur[i - 1]; const b = releve.pointeur[i];
    const d = Math.hypot(b.x - a.x, b.y - a.y);
    const cle = a.frais && b.frais ? 'suivi'
        : (a.frais && !b.frais ? 'perte' : (!a.frais && !b.frais ? 'fige' : 'retour'));
    sauts[cle] = Math.max(sauts[cle], d);
}
console.log(`  sauts : suivi ${sauts.suivi.toFixed(0)} · perte ${sauts.perte.toFixed(0)}`
    + ` · figé ${sauts.fige.toFixed(0)} · retour ${sauts.retour.toFixed(0)} px`);
const plusGrandSaut = Math.max(sauts.perte, sauts.fige);
const limiteSaut = releve.largeur * 0.12;
if (plusGrandSaut > limiteSaut) {
    throw new Error(`le pointeur saute de ${plusGrandSaut.toFixed(0)} px `
        + `(limite ${limiteSaut.toFixed(0)}) : il se téléporte quand la main se perd`);
}
console.log(`✓ aucun saut du pointeur (${plusGrandSaut.toFixed(0)} px au pire)`);

// Le centre de l'écran était la valeur de repli : s'y retrouver pile
// signale que le défaut est revenu.
const centre = releve.largeur / 2;
const auCentre = releve.pointeur.filter((p) => !p.frais && Math.abs(p.x - centre) < 4).length;
if (auCentre > 2) {
    throw new Error(`${auCentre} positions au centre exact : le repli au centre est revenu`);
}
console.log('✓ aucune position de repli au centre');

// --- 2. Le visage maintenu suit la tête ---
if (releve.maintenues < 5) {
    throw new Error(`seulement ${releve.maintenues} trames de visage maintenues : `
        + 'le faux pont devrait en produire une sur cinq');
}
const moyenne = releve.visage.reduce((s, v) => s + v, 0) / releve.visage.length;
const ecart = Math.sqrt(releve.visage.reduce((s, v) => s + (v - moyenne) ** 2, 0)
    / releve.visage.length);
const relatif = ecart / moyenne;
if (relatif > 0.3) {
    throw new Error(`l'écart nez-tête varie de ${(relatif * 100).toFixed(0)} % : `
        + 'le masque décroche de la tête pendant les trames maintenues');
}
console.log(`✓ masque collé à la tête (${releve.maintenues} trames maintenues, `
    + `écart nez-tête stable à ${(relatif * 100).toFixed(0)} %)`);

console.log('\n✅ TOUT PASSE');
await navigateur.close();
