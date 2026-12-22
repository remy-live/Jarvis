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


/* ------------------------------------------------------------------
   LE POINTAGE NE DOIT PAS VACILLER ENTRE DEUX MAINS LEVÉES

   « Je peux avoir deux curseurs P1. » La page n'en dessine qu'un par
   image : il alternait donc entre les deux mains, et le lissage, qui ne
   suit pas un va-et-vient à soixante hertz, se posait entre elles — d'où
   « un cercle au tiers et l'autre aux deux tiers de la ligne entre les
   deux mains ».

   La marge d'hystérésis était inversée : elle exigeait de la main en
   place qu'elle soit PLUS HAUTE que sa rivale pour garder le pointage.
   À hauteurs égales la condition échouait, et comme la marge change de
   signe avec le camp, le pointage repartait aussitôt : une bascule par
   image, par construction et non par tremblement.

   Exige le faux pont avec MAINS_EGALES=1.
   ------------------------------------------------------------------ */
{
    const r = await page.evaluate(async () => {
        const l = window.labo;
        let bascules = 0; let precedent = null;
        const xs = [];
        for (let i = 0; i < 200; i++) {
            const side = l.inputs.kinect?._buffers?.[0]?.side ?? null;
            if (side && precedent && side !== precedent) bascules++;
            if (side) precedent = side;
            const j = l.inputs.players?.[0];
            if (j?.detected && Number.isFinite(j.x)) xs.push(j.x);
            await new Promise((res) => setTimeout(res, 20));
        }
        let saut = 0;
        for (let i = 1; i < xs.length; i++) saut = Math.max(saut, Math.abs(xs[i] - xs[i - 1]));
        return { bascules, saut, mesures: xs.length };
    });

    if (r.mesures < 100) throw new Error(`${r.mesures} mesures seulement`);
    if (r.bascules > 3) {
        throw new Error(`${r.bascules} bascules de main en quatre secondes `
            + `(saut max ${r.saut.toFixed(0)} px) : le pointage vacille`);
    }
    console.log(`✓ pointage stable mains à hauteur égale `
        + `(${r.bascules} bascules, saut max ${r.saut.toFixed(0)} px)`);
}

/* ------------------------------------------------------------------
   UN POINT DE VISAGE ABERRANT NE DOIT PAS EMPORTER LE MASQUE

   « Les points verts de la bouche restent à la bonne place, les autres se
   retrouvent dans le coin de l'image puis reviennent très vite. »

   Ce contraste désigne le coupable. Les coins de bouche sont écrits
   directement depuis le capteur ; tout le reste est placé autour du nez.
   Le moteur de visage de la Kinect rend des points aberrants quand son
   ajustement se dégrade, (0,0) compris, et le pont ne rejetait que
   l'infini et NaN — sur X seulement. Un nez sur l'origine emportait donc
   le centre du masque, et avec lui le front, les joues et les sourcils.

   L'épreuve ne suppose aucun coin : avec le miroir du pont, l'origine
   atterrit à droite, pas à gauche. Elle mesure l'écart à la tête du
   squelette, qui ne dépend d'aucune convention.

   Exige le faux pont avec NEZ_INVALIDE=1.
   ------------------------------------------------------------------ */
{
    const r = await page.evaluate(async () => {
        let loin = 0; let vus = 0; let pire = 0;
        const reperes = window.labo.reperes();
        for (let i = 0; i < 180; i++) {
            const j = window.labo.inputs.players?.[0];
            const joue = j?.face?.raw?.[234];
            const tete = j?.poseLandmarks?.[0];
            if (joue?.visibility > 0 && tete?.visibility > 0) {
                const a = window.labo.placer(joue, reperes.mains);
                const b = window.labo.placer(tete, reperes.pose);
                if (a && b) {
                    vus++;
                    const d = Math.hypot(a.x - b.x, a.y - b.y);
                    pire = Math.max(pire, d);
                    if (d > 150) loin++;
                }
            }
            await new Promise((res) => setTimeout(res, 25));
        }
        return { loin, vus, pire };
    });

    if (r.vus < 50) throw new Error(`${r.vus} mesures seulement sur la joue`);
    if (r.loin > 0) {
        throw new Error(`la joue du masque s'écarte jusqu'à ${r.pire.toFixed(0)} px de la `
            + `tête, ${r.loin} fois au-delà de 150 px : un point aberrant emporte le masque`);
    }
    console.log(`✓ un nez aberrant n'emporte plus le masque `
        + `(écart max à la tête ${r.pire.toFixed(0)} px sur ${r.vus} mesures)`);
}

/* ------------------------------------------------------------------
   COHÉRENCE DES FAMILLES DANS LES DEUX ÉTATS DU MIROIR

   « Les petits points verts sautent alors que le point bleu du visage
   est au bon endroit », et « l'image et le squelette sont bons quand je
   désactive le miroir ».

   Les trois familles n'arrivent pas dans le même repère : la page les y
   ramène avec un drapeau par famille. Si un seul drapeau est faux, cette
   famille part en miroir des autres — elle se balance à l'inverse de la
   tête, ce qu'on lit comme un saut.

   L'épreuve : le nuage du visage doit se superposer au point de tête du
   squelette, et le poignet de la main à celui du squelette. Dans LES DEUX
   états du miroir, car le bouton ne doit déplacer que l'affichage.
   ------------------------------------------------------------------ */
async function ecarts() {
    return page.evaluate(() => {
        const l = window.labo;
        const j = l.inputs.players?.[0];
        const r = l.reperes();
        const tete = j?.poseLandmarks?.[0];
        // Le PLUS PROCHE des deux poignets du squelette. Choisir « le
        // gauche » exigerait de savoir laquelle des deux mains est suivie
        // ET comment la Kinect nomme les côtés une fois miroitée — deux
        // conventions à se tromper. Si les familles sont en miroir l'une
        // de l'autre, même le plus proche reste loin.
        const poignets = [j?.poseLandmarks?.[15], j?.poseLandmarks?.[16]]
            .filter((p) => p && p.visibility > 0);
        const visage = j?.face?.raw;
        const main = j?.hand?.raw?.[0];
        if (!tete || !visage?.length || !main) return null;

        // Centre du nuage de visage, dans l'espace où il est dessiné.
        let sx = 0; let sy = 0; let n = 0;
        for (const p of visage) {
            const q = l.placer(p, r.mains);
            if (q) { sx += q.x; sy += q.y; n++; }
        }
        if (!n) return null;

        const pTete = l.placer(tete, r.pose);
        const pMain = l.placer(main, r.mains);
        if (!pTete || !pMain) return null;

        let ecartPoignet = null;
        for (const w of poignets) {
            const q = l.placer(w, r.pose);
            if (!q) continue;
            const d = Math.hypot(pMain.x - q.x, pMain.y - q.y);
            if (ecartPoignet === null || d < ecartPoignet) ecartPoignet = d;
        }

        return {
            visage: Math.hypot(sx / n - pTete.x, sy / n - pTete.y),
            poignet: ecartPoignet,
            largeur: document.getElementById('vue').width
        };
    });
}

for (const miroirVoulu of [true, false]) {
    const etat = await page.evaluate(() =>
        document.getElementById('miroir').getAttribute('aria-pressed') === 'true');
    if (etat !== miroirVoulu) await page.click('#miroir');
    await page.waitForTimeout(600);

    let pireVisage = 0; let pirePoignet = 0; let vus = 0;
    for (let i = 0; i < 25; i++) {
        const e = await ecarts();
        if (e) {
            vus++;
            pireVisage = Math.max(pireVisage, e.visage);
            if (e.poignet !== null) pirePoignet = Math.max(pirePoignet, e.poignet);
        }
        await page.waitForTimeout(80);
    }
    if (!vus) throw new Error(`miroir ${miroirVoulu} : aucune mesure`);

    const largeur = (await ecarts())?.largeur || 640;
    const limite = largeur * 0.22;   // le nuage de visage entoure la tête
    const nom = miroirVoulu ? 'miroir actif' : 'miroir coupé';
    if (pireVisage > limite) {
        throw new Error(`${nom} : le visage est à ${pireVisage.toFixed(0)} px du point `
            + `de tête (limite ${limite.toFixed(0)}) — il est dessiné en miroir des autres`);
    }
    if (pirePoignet > largeur * 0.12) {
        throw new Error(`${nom} : le poignet de la main est à ${pirePoignet.toFixed(0)} px `
            + 'de celui du squelette');
    }
    console.log(`✓ ${nom} : visage à ${pireVisage.toFixed(0)} px de la tête, `
        + `poignet à ${pirePoignet.toFixed(0)} px`);
}

console.log('\n✅ TOUT PASSE');
await navigateur.close();
