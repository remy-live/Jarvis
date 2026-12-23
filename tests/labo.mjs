/**
 * LABORATOIRE — la zone de test unifiée
 *
 * Une page de diagnostic qui ment est pire que pas de page du tout : elle
 * fait prendre un défaut pour un réglage. Ce test vérifie donc que ses
 * chiffres viennent bien de la source, et non d'un affichage par défaut.
 *
 * Exige le faux pont (node tests/fake-bridge.mjs 8181).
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
const page = await navigateur.newPage({ viewport: { width: 1500, height: 1000 } });

const incidents = [];
page.on('pageerror', (e) => incidents.push(`exception : ${e}`));
page.on('console', (m) => {
    if (m.type() !== 'error') return;
    if (/favicon|8181|XNNPACK|WebSocket|NotFound/i.test(m.text())) return;
    incidents.push(`console : ${m.text()}`);
});

await page.goto(`${BASE}/labo.html`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.labo?.inputs?.isReady, null, { timeout: 90000 });
await page.waitForTimeout(3500);

/** Lit un tableau du laboratoire tel qu'il s'affiche. */
const lire = (id) => page.evaluate((cible) => {
    const sortie = {};
    for (const tr of document.querySelectorAll(`#${cible} tr`)) {
        sortie[tr.cells[0].textContent.trim()] = tr.cells[1].textContent.trim();
    }
    return sortie;
}, id);

// --- 1. Source Kinect ---
const source = await lire('t-source');
if (!/kinect/i.test(source.mode)) throw new Error(`mode ${source.mode} : lancez le faux pont`);
console.log(`✓ source Kinect reconnue (${source['images/s']} images/s)`);

if (!/\d+\/s/.test(source['pont couleur'])) {
    throw new Error(`flux couleur non reçu : ${source['pont couleur']}`);
}
if (!/\d+\/s/.test(source['pont profondeur'])) {
    throw new Error(`flux profondeur non reçu : ${source['pont profondeur']}`);
}
// Le pont n'écoute que sur les noms d'hôte qu'il a déclarés. La page doit
// employer le MÊME que KinectInput, sinon le port répond mais la demande
// est refusée — et la page conclut à tort que le pont est absent.
const hotes = await page.evaluate(() => {
    const vus = new Set();
    for (const entree of performance.getEntriesByType('resource')) {
        if (/:8181/.test(entree.name)) vus.add(new URL(entree.name).hostname);
    }
    return [...vus];
});
if (hotes.length > 1) {
    throw new Error(`la page interroge le pont sous plusieurs noms : ${hotes.join(', ')}`);
}

console.log(`✓ flux reçus — couleur ${source['pont couleur']}`
    + ` · profondeur ${source['pont profondeur']}`);

// --- 1 bis. Tout tient sur un écran ---
// Une page de diagnostic qu'il faut faire défiler cache toujours la moitié
// de ce qu'on est venu y lire ; et c'est elle qu'on consulte quand rien ne
// marche, donc au pire moment pour chercher un panneau hors champ.
for (const taille of [{ width: 1920, height: 1080 }, { width: 1366, height: 768 }]) {
    await page.setViewportSize(taille);
    await page.waitForTimeout(700);
    const debord = await page.evaluate(() => ({
        page: document.documentElement.scrollHeight,
        ecran: window.innerHeight
    }));
    if (debord.page > debord.ecran + 2) {
        throw new Error(`en ${taille.width}×${taille.height}, la page déborde `
            + `de ${debord.page - debord.ecran} px`);
    }
}
console.log('✓ tout tient sur un écran (1920×1080 et 1366×768)');
await page.setViewportSize({ width: 1500, height: 1000 });
await page.waitForTimeout(700);

// --- 2. Les points annoncés sont bien remplis ---
const points = await lire('t-points');
for (const famille of ['pose', 'main', 'visage']) {
    const texte = points[famille];
    const [vus, sur] = (texte.match(/(\d+)\s*\/\s*(\d+)/) || []).slice(1).map(Number);
    if (!vus) throw new Error(`famille ${famille} : aucun point fourni (${texte})`);
    console.log(`✓ ${famille.padEnd(7)} ${vus} points fournis sur ${sur}`);
}

// Le visage de la Kinect est volontairement clairsemé : si la page annonçait
// 468 points remplis, c'est qu'elle compterait des cases vides.
const [vusVisage, surVisage] = (points.visage.match(/(\d+)\s*\/\s*(\d+)/) || [])
    .slice(1).map(Number);
if (surVisage !== 468) throw new Error(`le tableau visage devrait faire 468 cases, pas ${surVisage}`);
if (vusVisage > 40) {
    throw new Error(`${vusVisage} points de visage annoncés : la Kinect n'en fournit qu'une poignée`);
}
console.log(`✓ visage clairsemé reconnu comme tel (${vusVisage} sur 468)`);

// --- 2 bis. Les familles tombent au même endroit ---
// C'est le défaut vu à l'écran : un squelette « décalé », parce que la pose
// et les mains n'arrivent pas dans le même repère et que la page leur
// appliquait le même miroir. Compter les points ne l'attrape pas, et
// comparer des centres de gravité non plus — un corps centré se miroite
// sans bouger. L'oracle qui tranche : le poignet de la main dessinée doit
// tomber sur l'un des deux poignets du squelette dessiné.
// Un seul instantané ne suffit pas : quand le bras du corps de test passe
// près de l'axe, un miroir inversé ne le déplace presque pas et le contrôle
// passerait à vide. On suit donc le poignet pendant trois secondes et on
// retient le pire écart — le bras finit toujours par s'écarter.
const pire = await page.evaluate(async () => {
    const l = window.labo;
    const distance = (a, b) => (a && b) ? Math.hypot(a.x - b.x, a.y - b.y) : Infinity;
    let max = 0; let releves = 0;

    for (let i = 0; i < 30; i++) {
        const j = l.inputs.players?.[0];
        if (j?.hand?.raw && j?.poseLandmarks) {
            const r = l.reperes();
            const main = l.placer(j.hand.raw[0], r.mains);
            const proche = Math.min(
                distance(main, l.placer(j.poseLandmarks[15], r.pose)),
                distance(main, l.placer(j.poseLandmarks[16], r.pose)));
            if (Number.isFinite(proche)) { max = Math.max(max, proche); releves++; }
        }
        await new Promise((r) => setTimeout(r, 100));
    }
    return { max, releves, largeur: document.getElementById('vue').width };
});

if (pire.releves < 15) throw new Error(`seulement ${pire.releves} relevés de poignet`);
const limite = pire.largeur * 0.08;
if (pire.max > limite) {
    throw new Error(`le poignet de la main s'écarte jusqu'à ${pire.max.toFixed(0)} px du `
        + `poignet le plus proche du squelette (limite ${limite.toFixed(0)}) : `
        + 'un miroir est appliqué de travers');
}
const plusProche = pire.max;
console.log(`✓ poignets de la main et du squelette confondus (${plusProche.toFixed(0)} px)`);

// --- 2 ter. Relancer ne doit pas multiplier les abonnements ---
// Fermer un socket déclenchait son onclose, qui replanifiait une ouverture
// pendant qu'on en ouvrait une à la main : deux sockets, puis quatre. Sur
// la borne, le journal affichait « flux ouvert » douze fois en trente
// secondes et la page tombait à deux images par seconde, chaque socket
// décodant ses propres images.
const avantRelances = await page.evaluate(() =>
    (document.getElementById('journal').textContent.match(/flux \w+ ouvert/g) || []).length);

for (let i = 0; i < 3; i++) {
    await page.click('#relancer');
    await page.waitForTimeout(2500);
}
await page.waitForTimeout(3000);

const apresRelances = await page.evaluate(() =>
    (document.getElementById('journal').textContent.match(/flux \w+ ouvert/g) || []).length);

// Trois relances, deux flux : six réouvertures au plus. Au-delà, les
// abonnements se dupliquent.
const ouvertures = apresRelances - avantRelances;
if (ouvertures > 6) {
    throw new Error(`${ouvertures} réouvertures pour trois relances : `
        + 'les abonnements se multiplient');
}
console.log(`✓ trois relances donnent ${ouvertures} réouvertures, pas une cascade`);

const fps = await page.evaluate(() => {
    const t = [...document.querySelectorAll('#t-source tr')]
        .find((tr) => tr.cells[0].textContent.trim() === 'images/s');
    return parseFloat(t?.cells[1].textContent || '0');
});
if (fps < 20) throw new Error(`la page ne tient que ${fps} images/s après les relances`);
console.log(`✓ la page tient ${fps} images/s après les relances`);

// --- 2 quater. Les calques commandent les modèles, pas seulement le tracé ---
// Avec trois modèles actifs, le travailleur n'en lance qu'un par image : chacun
// ne voit qu'une image sur trois. Couper une famille doit lui rendre son
// rythme, donc arrêter réellement son modèle.
const avantCoupure = await page.evaluate(() => ({
    face: window.labo.inputs.enableFace,
    pose: window.labo.inputs.enablePose,
    hands: window.labo.inputs.enableHands
}));
if (!avantCoupure.face || !avantCoupure.pose || !avantCoupure.hands) {
    throw new Error(`le laboratoire ne demande pas les trois modèles : `
        + JSON.stringify(avantCoupure));
}

await page.click('[data-couche="face"]');
await page.waitForTimeout(400);
const apresCoupure = await page.evaluate(() => ({
    face: window.labo.inputs.enableFace,
    pose: window.labo.inputs.enablePose
}));
if (apresCoupure.face !== false) {
    throw new Error("éteindre le calque visage n'arrête pas son modèle");
}
if (apresCoupure.pose !== true) throw new Error('couper le visage a emporté la pose');
console.log('✓ couper un calque arrête bien son modèle');

await page.click('[data-couche="face"]');
await page.waitForTimeout(400);
if (!await page.evaluate(() => window.labo.inputs.enableFace)) {
    throw new Error('rallumer le calque visage ne relance pas son modèle');
}
console.log('✓ le rallumer le relance');

// --- 2 quater. Les DEUX mains du capteur sont visibles ---
// « La Kinect ne reconnaît qu'une main ? » — non : elle suit les deux, et la
// borne n'en retient qu'une pour le curseur. L'autre restait invisible au
// diagnostic, donc invérifiable.
const deuxMainsVues = await page.evaluate(() => window.labo.inputs.players[0]?.mains);
if (!deuxMainsVues?.gauche || !deuxMainsVues?.droite) {
    throw new Error('les deux mains du capteur ne sont pas exposées');
}
if (Math.abs(deuxMainsVues.gauche.x - deuxMainsVues.droite.x) < 0.02) {
    throw new Error('les deux mains sont au même endroit : ce n\'en est pas deux');
}
const ligneMains = await page.evaluate(() =>
    [...document.querySelectorAll('#t-mains tr')].map((r) => r.textContent).join(' | '));
if (!/mains vues/.test(ligneMains)) throw new Error('la ligne « mains vues » manque');
console.log('✓ les deux mains du capteur sont tracées et nommées');

// --- 2 quater bis. Choisir la webcam n'est pas une anomalie ---
// Le bandeau reprochait un choix délibéré : « le pont répond mais cette page
// est en mode vision », avec le conseil de prendre la Kinect, alors qu'on
// venait de demander la webcam. Vu de l'écran, cela ressemble à une panne.
await page.selectOption('#source', 'webcam');
await page.waitForTimeout(2500);
const bandeau = await page.evaluate(() => {
    const b = document.getElementById('bandeau');
    return { classe: b.className, texte: b.textContent };
});
if (/choisissez « Kinect » dans la liste/.test(bandeau.texte)
    && !/comme demandé/.test(bandeau.texte)) {
    throw new Error('le bandeau reproche la webcam alors qu\'elle a été choisie');
}
if (bandeau.classe.includes('visible') && !bandeau.classe.includes('calme')) {
    throw new Error(`bandeau d'alerte sur un choix délibéré : « ${bandeau.texte} »`);
}
console.log('✓ choisir la webcam ne déclenche pas d\'alerte');
await page.selectOption('#source', 'auto');
await page.waitForTimeout(2000);

// --- 2 quinquies. Le laboratoire peut demander deux mains ---
// `numHands` suit le nombre de joueurs, et la borne en déclare un : « MediaPipe
// ne voit qu'une main ». Ce n'est pas une panne, mais le laboratoire doit
// pouvoir en demander deux pour montrer ce que le capteur sait faire.
const mainsAvant = await page.evaluate(() => window.labo.inputs.trackedPlayers);
await page.click('#mains-2');
await page.waitForTimeout(500);
const mainsApres = await page.evaluate(() => window.labo.inputs.trackedPlayers);
if (mainsAvant !== 1 || mainsApres !== 2) {
    throw new Error(`nombre de mains ${mainsAvant} → ${mainsApres}, attendu 1 → 2`);
}
await page.click('#mains-2');
await page.waitForTimeout(500);
if (await page.evaluate(() => window.labo.inputs.trackedPlayers) !== 1) {
    throw new Error('le bouton ne revient pas à une main');
}
console.log('✓ le laboratoire bascule entre une et deux mains');

// --- 3. La profondeur est bien dessinée, pas seulement reçue ---
const profondeurDessinee = await page.evaluate(() => {
    const c = document.getElementById('profondeur');
    const data = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let allumes = 0;
    for (let i = 0; i < data.length; i += 4 * 97) {
        if (data[i] + data[i + 1] + data[i + 2] > 24) allumes++;
    }
    return allumes;
});
if (profondeurDessinee < 20) {
    throw new Error(`canevas de profondeur quasi vide (${profondeurDessinee} points allumés)`);
}
console.log(`✓ profondeur dessinée (${profondeurDessinee} points échantillonnés allumés)`);

// --- 4. La vue principale porte bien les tracés ---
const vueDessinee = await page.evaluate(() => {
    const c = document.getElementById('vue');
    const data = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let allumes = 0;
    for (let i = 0; i < data.length; i += 4 * 53) {
        if (data[i] + data[i + 1] + data[i + 2] > 24) allumes++;
    }
    return allumes;
});
if (vueDessinee < 50) throw new Error(`vue principale quasi vide (${vueDessinee})`);
console.log(`✓ vue principale dessinée (${vueDessinee})`);

await page.screenshot({ path: process.env.CAPTURE_KINECT
    || '/tmp/claude-0/s/825987753981/scratchpad/labo-kinect.png', fullPage: true });

// --- 5. Les bascules agissent vraiment ---
await page.click('[data-couche="fond"]');
await page.click('[data-couche="face"]');
await page.waitForTimeout(600);
const apresBascule = await lire('t-points');
if (!/absent|0 \//.test(apresBascule.visage) && apresBascule.visage === points.visage) {
    throw new Error('éteindre le calque visage n\'a rien changé');
}
console.log('✓ les calques s\'éteignent');
await page.click('[data-couche="face"]');
await page.click('[data-couche="fond"]');

// --- 6. Bascule vers la webcam ---
await page.evaluate(() => {
    const d = window.labo.inputs.diagnostics;
    window.__coutsKinect = Object.fromEntries(
        ['hand', 'pose', 'face'].map((k) => [k, d.samples?.[k] || 0]));
});
await page.selectOption('#source', 'webcam');
await page.waitForFunction(() => window.labo.inputs.mode === 'vision', null, { timeout: 120000 });
await page.waitForTimeout(2500);
const apres = await lire('t-source');
if (!/vision/i.test(apres.mode)) throw new Error(`bascule webcam ratée : ${apres.mode}`);
console.log(`✓ bascule vers la webcam (délégué ${apres['délégué']})`);

const pointsWebcam = await lire('t-points');
const surVisageWebcam = (pointsWebcam.visage.match(/\/\s*(\d+)/) || [])[1];
if (surVisageWebcam && Number(surVisageWebcam) !== 468) {
    throw new Error(`tableau visage inattendu en webcam : ${pointsWebcam.visage}`);
}
console.log(`✓ MediaPipe actif (visage ${pointsWebcam.visage})`);

// En mode Kinect la borne ne fait AUCUNE inférence : le capteur suit sur son
// propre matériel. Les coûts par modèle n'ont donc de sens qu'en webcam, et
// c'est là qu'un panneau resté à « — » trahirait une page morte.
// L'étalonnage remet les compteurs à zéro entre deux délégués : il faut
// laisser le temps à la mesure d'aboutir plutôt que de lire au milieu.
await page.waitForFunction(() => {
    const d = window.labo.inputs.diagnostics;
    return ['hand', 'pose', 'face'].some((k) => (d.samples?.[k] || 0) > 0);
}, null, { timeout: 90000 }).catch(() => {
    throw new Error('aucun échantillon de coût en mode webcam : le panneau resterait vide');
});
const coutsVus = await page.evaluate(() => {
    const d = window.labo.inputs.diagnostics;
    return Object.fromEntries(['hand', 'pose', 'face'].map((k) => [k, d.samples?.[k] || 0]));
});
// Le panneau qui distingue « le modèle ne trouve personne » de « le modèle
// reçoit du noir ». Sans lui, les deux donnent le même tableau vide, et on
// perd une soirée à chercher du mauvais côté.
const analyse = await page.evaluate(() => {
    const c = document.getElementById('analyse');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let somme = 0; let n = 0;
    for (let k = 0; k < d.length; k += 4 * 37) { somme += d[k] + d[k + 1] + d[k + 2]; n++; }
    return {
        taille: `${c.width}×${c.height}`,
        luminosite: somme / n / 3,
        etat: document.getElementById('analyse-etat').textContent
    };
});
if (analyse.luminosite < 6) {
    throw new Error(`l'image soumise au modèle est noire (${analyse.luminosite.toFixed(1)}/255) `
        + 'ou le panneau ne la capte pas');
}
if (!/\d+×\d+/.test(analyse.etat)) {
    throw new Error(`le panneau n'annonce pas de dimensions : "${analyse.etat}"`);
}
console.log(`✓ image soumise au modèle visible (${analyse.taille}, `
    + `luminosité ${analyse.luminosite.toFixed(0)}/255)`);

console.log(`✓ coûts relevés en webcam (mains ${coutsVus.hand} · pose ${coutsVus.pose}`
    + ` · visage ${coutsVus.face} mesures)`);

const coutsKinect = await page.evaluate(() => window.__coutsKinect);
if (Object.values(coutsKinect).some((n) => n > 0)) {
    throw new Error(`la Kinect a déclenché des inférences MediaPipe : ${JSON.stringify(coutsKinect)}`);
}
console.log('✓ aucune inférence MediaPipe pendant le mode Kinect');

await page.screenshot({ path: process.env.CAPTURE
    || '/tmp/claude-0/s/825987753981/scratchpad/labo.png', fullPage: true });

if (incidents.length) throw new Error(`incidents :\n  ${incidents.join('\n  ')}`);
console.log('✓ aucune exception ni erreur console');

console.log('\n✅ TOUT PASSE');
await navigateur.close();
