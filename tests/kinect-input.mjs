/**
 * ENTRÉE KINECT, DE BOUT EN BOUT
 *
 * Vérifie que la borne détecte le pont, bascule en mode kinect, traduit le
 * squelette dans le contrat joueur, et retombe sur la souris si le pont se
 * tait. Aucun capteur requis : tests/fake-bridge.mjs tient le rôle.
 *
 *     npm install --no-save playwright
 *     node scripts/serve.mjs 8123 &
 *     node tests/fake-bridge.mjs 8181 &
 *     node tests/kinect-input.mjs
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
    permissions: ['camera'],
    viewport: { width: 1280, height: 800 }
});
const page = await context.newPage();

const errors = [];
page.on('pageerror', (event) => errors.push(String(event)));
page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });

try {
    await page.goto(URL, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.jarvis?.engine?.isRunning === true, { timeout: 90000 });

    // --- La Kinect doit l'emporter sur la webcam ---
    const mode = await page.evaluate(() => window.jarvis.inputs.mode);
    if (mode !== 'kinect') throw new Error(`mode « ${mode} » au lieu de « kinect »`);
    console.log('✓ mode kinect retenu devant la webcam');

    // ON QUITTE LE MENU AVANT DE POSER LES DÉTECTEURS.
    //
    // Le menu se pilote à la main depuis qu'il a une boucle `update` : une
    // main qui s'attarde sur une carte lance le jeu, et le `setup` de ce jeu
    // redéclare les détecteurs, effaçant ceux que cette épreuve venait de
    // demander. La main de synthèse du faux pont passe sur la grille et
    // ralentit aux extrémités de sa course, ce qui suffisait : l'épreuve
    // échouait une fois sur deux, sur « poseLandmarks absent », sans que
    // l'entrée Kinect y soit pour rien.
    //
    // Un jeu quelconque fait l'affaire — on y réclame ensuite les trois
    // familles, comme le ferait un jeu de pose. C'est aussi la façon de
    // vérifier qu'activer le visage n'en fabrique pas un là où le pont n'en
    // envoie pas.
    await page.evaluate(() => {
        const jeux = window.jarvis.engine.registry.getPlayable();
        window.jarvis.engine.loadGame((jeux.find((g) => g.id !== 'menu_holo') || jeux[0]).id);
    });
    await page.waitForFunction(() => window.jarvis.engine.currentState
        && window.jarvis.engine.currentState.id !== 'menu_holo', null, { timeout: 20000 });

    await page.evaluate(() => window.jarvis.inputs.setActiveTrackers({
        hands: true, pose: true, face: true
    }));
    await page.waitForTimeout(1500);

    // --- Le contrat joueur est rempli ---
    const joueur = await page.evaluate(() => {
        const p = window.jarvis.inputs.players[0];
        return {
            detected: p.detected,
            type: p.type,
            x: p.x, y: p.y,
            indexTip: p.indexTip,
            handCenter: p.handCenter,
            aPose: !!p.poseLandmarks,
            aMain: !!p.hand,
            aVisage: !!p.face,
            virtW: window.jarvis.display.virtW,
            virtH: window.jarvis.display.virtH
        };
    });

    if (!joueur.detected) throw new Error('joueur non détecté');
    if (joueur.type !== 'kinect') throw new Error(`type « ${joueur.type} »`);
    console.log(`✓ joueur détecté (type ${joueur.type})`);

    if (!joueur.aPose) throw new Error('poseLandmarks absent');
    if (!joueur.aMain) throw new Error('main absente');
    console.log('✓ pose et main présentes');

    if (!joueur.aVisage) throw new Error('visage absent alors que le pont en envoie un');
    console.log('✓ visage présent');

    // --- Le visage tombe aux bons indices MediaPipe ---
    const visage = await page.evaluate(() => {
        const raw = window.jarvis.inputs.players[0].face.raw;
        const lire = (i) => ({ x: raw[i].x, y: raw[i].y, v: raw[i].visibility });
        return {
            nez: lire(1), front: lire(10), menton: lire(152),
            oeilG: [lire(386), lire(374)], oeilD: [lire(159), lire(145)],
            bouche: [lire(13), lire(14)], coins: [lire(61), lire(291)]
        };
    });

    if (!(visage.front.y < visage.nez.y && visage.nez.y < visage.menton.y)) {
        throw new Error('front / nez / menton ne sont pas empilés dans cet ordre');
    }
    if (!(visage.coins[0].x < visage.coins[1].x)) {
        throw new Error('les coins de bouche sont croisés');
    }
    for (const [nom, paire] of [['œil gauche', visage.oeilG], ['œil droit', visage.oeilD],
                                ['bouche', visage.bouche]]) {
        if (paire.some((p) => !p.v)) throw new Error(`${nom} non renseigné`);
        if (!(paire[0].y < paire[1].y)) throw new Error(`${nom} : paupières inversées`);
    }
    console.log('✓ visage cohérent (front < nez < menton, paupières et bouche ordonnées)');

    // --- L'inclinaison n'est ni amplifiée ni inversée ---
    // Les coordonnées normalisées n'étant pas carrées, l'angle doit être
    // mesuré après remise à l'échelle — faute de quoi 12° se lisent 21°.
    const Y_SQUARE = 9 / 16;
    const milieu = (paire) => ({
        x: (paire[0].x + paire[1].x) / 2,
        y: ((paire[0].y + paire[1].y) / 2) * Y_SQUARE
    });
    const g = milieu(visage.oeilG);
    const d = milieu(visage.oeilD);
    const angle = (Math.atan2(g.y - d.y, g.x - d.x) * 180) / Math.PI;

    // 12° imposés par le faux pont, miroir compris : le signe suit l'axe,
    // seule l'amplitude est en jeu ici.
    if (Math.abs(Math.abs(angle) - 12) > 2.5) {
        throw new Error(`inclinaison lue ${angle.toFixed(1)}° au lieu de 12° (amplifiée ou inversée)`);
    }
    console.log(`✓ inclinaison fidèle (${angle.toFixed(1)}° pour 12° imposés)`);

    // --- Chauffe de l'échelle ---
    // Le rapport visage/squelette est une médiane sur dix secondes. Le faux
    // pont grimace un quart du temps dès la première image, ce qu'aucun
    // joueur réel ne fait avant que la partie commence : on laisse donc la
    // médiane se remplir, comme elle le ferait devant un visage neutre.
    await page.waitForTimeout(11000);
    console.log('✓ médiane d\'échelle remplie');

    // --- Le bruit du capteur est bien amorti ---
    // Le faux pont secoue ses points de ±0,004 (environ 8 px) et son visage
    // est par ailleurs immobile : tout ce qui bouge en sortie vient de là.
    // Le front est posé à deux écarts d'yeux du nez, donc c'est le point où
    // l'amplification se voit le plus.
    const releves = [];
    for (let i = 0; i < 40; i++) {
        releves.push(await page.evaluate(() => {
            const p = window.jarvis.inputs.players[0].face.raw[10];
            return { x: p.x, y: p.y };
        }));
        await page.waitForTimeout(60);
    }

    const moyenne = (liste) => liste.reduce((a, b) => a + b, 0) / liste.length;
    const mx = moyenne(releves.map((p) => p.x));
    const my = moyenne(releves.map((p) => p.y));
    const ecart = Math.sqrt(moyenne(releves.map(
        (p) => (p.x - mx) ** 2 * 1920 ** 2 + (p.y - my) ** 2 * 1080 ** 2)));

    // Sans lissage, l'amplification porterait ce bruit à une quinzaine de
    // pixels. Le seuil vérifie l'amortissement, pas une valeur exacte.
    if (ecart > 4) {
        throw new Error(`front instable : ${ecart.toFixed(1)} px d'écart-type, lissage inopérant`);
    }
    console.log(`✓ bruit amorti (front à ${ecart.toFixed(1)} px d'écart-type)`);

    // --- Le squelette est amorti lui aussi ---
    // La tête du faux pont est fixe, et secouée du même bruit : tout ce qui
    // bouge en sortie est du bruit résiduel. Les membres, eux, se balancent,
    // et l'assertion d'amplitude du pointeur plus bas garde la réactivité.
    const tetes = [];
    for (let i = 0; i < 40; i++) {
        tetes.push(await page.evaluate(() => {
            const p = window.jarvis.inputs.players[0].pose.raw[0];
            return { x: p.x, y: p.y };
        }));
        await page.waitForTimeout(50);
    }
    const tx = moyenne(tetes.map((p) => p.x));
    const ty = moyenne(tetes.map((p) => p.y));
    const ecartTete = Math.sqrt(moyenne(tetes.map(
        (p) => (p.x - tx) ** 2 * 1920 ** 2 + (p.y - ty) ** 2 * 1080 ** 2)));

    if (ecartTete > 4) {
        throw new Error(`tête instable : ${ecartTete.toFixed(1)} px d'écart-type, squelette non lissé`);
    }
    console.log(`✓ squelette amorti (tête à ${ecartTete.toFixed(1)} px d'écart-type)`);

    // --- Le pointeur ne saute pas d'une main à l'autre ---
    // Sans hystérésis sur le choix de la main, le bruit du capteur fait
    // basculer le pointage dès que les deux mains passent à hauteur voisine,
    // et le curseur traverse l'écran à chaque bascule.
    const trace = [];
    for (let i = 0; i < 80; i++) {
        trace.push(await page.evaluate(() => window.jarvis.inputs.players[0].x));
        await page.waitForTimeout(35);
    }
    const largeur = await page.evaluate(() => window.jarvis.engine.display.virtW);
    const sauts = trace.filter((x, i) => i > 0 && Math.abs(x - trace[i - 1]) > largeur * 0.15).length;

    if (sauts > 2) {
        throw new Error(`${sauts} sauts du pointeur sur ${trace.length} relevés : hystérésis inopérante`);
    }
    console.log(`✓ pointage stable (${sauts} saut(s) sur ${trace.length} relevés)`);

    // --- L'échelle du visage ignore les expressions ---
    // Le masque tire TOUTE sa taille de la distance front→menton. Le faux
    // pont resserre l'écart des yeux de 15 % quand la bouche s'ouvre, comme
    // le capteur semble le faire : la médiane doit absorber ces à-coups.
    const mesures = [];
    for (let i = 0; i < 60; i++) {
        mesures.push(await page.evaluate(() => {
            const raw = window.jarvis.inputs.players[0].face.raw;
            const d = (a, b) => Math.hypot(
                (raw[a].x - raw[b].x) * 1920, (raw[a].y - raw[b].y) * 1080);
            return {
                hauteur: d(10, 152),
                largeur: d(234, 454),
                bouche: d(13, 14) / d(10, 152),
                ouverte: window.jarvis.inputs.players[0].face.mouthOpen
            };
        }));
        await page.waitForTimeout(80);
    }

    const hauteurs = mesures.map((m) => m.hauteur);
    const variation = (Math.max(...hauteurs) - Math.min(...hauteurs)) / moyenne(hauteurs);
    if (variation > 0.06) {
        throw new Error(
            `la taille du visage varie de ${(variation * 100).toFixed(1)} % : le masque respire avec la bouche`);
    }
    console.log(`✓ échelle stable (${(variation * 100).toFixed(1)} % de variation)`);

    // La largeur venait de deux indices jamais renseignés : elle valait zéro.
    if (!mesures.every((m) => m.largeur > 20)) {
        throw new Error('largeur du visage nulle : les joues ne sont pas renseignées');
    }
    console.log(`✓ joues renseignées (largeur ${Math.round(moyenne(mesures.map((m) => m.largeur)))} px)`);

    // Grimaces exige mouthOpen > 0,24 ; l'ancien écart plafonnait à 0,225.
    const ouvertes = mesures.filter((m) => m.ouverte);
    if (!ouvertes.length) throw new Error('aucun relevé bouche ouverte');
    const metrique = Math.max(...ouvertes.map((m) => m.bouche));
    if (metrique <= 0.24) {
        throw new Error(`bouche ouverte mesurée ${metrique.toFixed(3)} : sous le seuil 0,24 du jeu`);
    }
    console.log(`✓ bouche ouverte franchit le seuil du jeu (${metrique.toFixed(3)} > 0,24)`);

    // --- Les expressions arrivent jusqu'au contrat joueur ---
    const bouches = [];
    for (let i = 0; i < 18; i++) {
        bouches.push(await page.evaluate(() => window.jarvis.inputs.players[0].face?.mouthOpen));
        await page.waitForTimeout(250);
    }
    if (!bouches.includes(true)) throw new Error('la bouche ne s\'ouvre jamais');
    if (!bouches.includes(false)) throw new Error('la bouche ne se ferme jamais');
    console.log(`✓ bouche suivie (${bouches.filter(Boolean).length} ouverte / ${bouches.length} relevés)`);

    // --- Le pointeur est du bon côté ---
    // La main droite de la personne tourne autour de nx ≈ 0.33, donc à
    // GAUCHE dans l'image. Après miroir, elle doit apparaître à DROITE.
    if (joueur.x < joueur.virtW * 0.5) {
        throw new Error(`pointeur à gauche (x=${joueur.x.toFixed(0)} / ${joueur.virtW}) : miroir inversé ?`);
    }
    console.log(`✓ pointeur miroité correctement (x=${joueur.x.toFixed(0)} sur ${joueur.virtW})`);

    // --- Les landmarks de pose tombent aux bons indices MediaPipe ---
    const pose = await page.evaluate(() => {
        const raw = window.jarvis.inputs.players[0].pose.raw;
        return [0, 11, 12, 15, 16, 23, 24, 27, 28].map((i) => ({
            i, x: raw[i].x, y: raw[i].y, v: raw[i].visibility
        }));
    });

    const parIndice = Object.fromEntries(pose.map((p) => [p.i, p]));
    if (!(parIndice[0].y < parIndice[23].y)) throw new Error('la tête n\'est pas au-dessus des hanches');
    if (!(parIndice[23].y < parIndice[27].y)) throw new Error('les hanches ne sont pas au-dessus des chevilles');
    if (!(parIndice[11].x > parIndice[12].x)) {
        throw new Error('épaules croisées : la gauche doit être à droite dans le repère caméra');
    }
    if (pose.some((p) => p.v === 0)) throw new Error('des articulations attendues sont marquées invisibles');
    console.log('✓ squelette cohérent aux indices MediaPipe (tête > hanches > chevilles, côtés respectés)');

    // --- Le pincement suit l'état de main ---
    const clics = [];
    for (let i = 0; i < 24; i++) {
        clics.push(await page.evaluate(() => window.jarvis.inputs.players[0].isClicking));
        await page.waitForTimeout(250);
    }
    if (!clics.includes(true)) throw new Error('la main ne se ferme jamais');
    if (!clics.includes(false)) throw new Error('la main ne s\'ouvre jamais');
    console.log(`✓ pincement suivi (${clics.filter(Boolean).length} fermée / ${clics.length} relevés)`);

    // --- Le pointeur bouge vraiment ---
    const positions = [];
    for (let i = 0; i < 8; i++) {
        positions.push(await page.evaluate(() => window.jarvis.inputs.players[0].x));
        await page.waitForTimeout(200);
    }
    const amplitude = Math.max(...positions) - Math.min(...positions);
    if (amplitude < 10) throw new Error(`pointeur figé (amplitude ${amplitude.toFixed(1)} px)`);
    console.log(`✓ pointeur mobile (amplitude ${amplitude.toFixed(0)} px)`);

    // --- La bascule miroir inverse bien le pointeur ---
    //
    // Comparer deux positions instantanées rendait ce test tributaire de la
    // phase du bras : si la main passe près du milieu de l'écran, l'inverser
    // ne la fait pas changer de côté, et le test criait au défaut. On moyenne
    // donc sur un tour complet du bras du faux pont — 2π/1,2 ≈ 5,24 s — ce
    // qui donne une position de référence que le balancement ne déplace plus.
    const PERIODE_BRAS = 5240;
    const moyennePointeur = async () => {
        const vus = [];
        const fin = Date.now() + PERIODE_BRAS;
        while (Date.now() < fin) {
            vus.push(await page.evaluate(() => window.jarvis.inputs.players[0].x));
            await page.waitForTimeout(60);
        }
        return moyenne(vus);
    };

    const mirroirAvant = await page.evaluate(() => window.jarvis.inputs.kinect.mirror);
    const avant = await moyennePointeur();
    await page.evaluate(() => window.jarvis.inputs.toggleKinectMirror());
    await page.waitForTimeout(500);
    const apres = await moyennePointeur();

    if (await page.evaluate(() => window.jarvis.inputs.kinect.mirror) === mirroirAvant) {
        throw new Error('la bascule miroir n\'a pas pris');
    }

    const attendu = joueur.virtW - avant;
    if (Math.abs(apres - attendu) > 90) {
        throw new Error(
            `miroir incorrect : ${apres.toFixed(0)} au lieu de ${attendu.toFixed(0)} (avant ${avant.toFixed(0)})`);
    }
    console.log(`\u2713 miroir K : pointeur passé de ${avant.toFixed(0)} à ${apres.toFixed(0)} sur ${joueur.virtW}`);

    await page.evaluate(() => window.jarvis.inputs.toggleKinectMirror());
    await page.waitForTimeout(400);

    const vraies = errors.filter(
        (error) => !/favicon|Download error|net::ERR_|XNNPACK|TensorFlow Lite|^INFO:/i.test(error)
    );
    if (vraies.length) {
        vraies.slice(0, 5).forEach((error) => console.log('   ⚠️ ' + error.slice(0, 200)));
        throw new Error(`${vraies.length} erreur(s) console`);
    }
    console.log('✓ aucune erreur console');

    // --- Couper une famille n'enlève rien sous Kinect ---
// Les drapeaux épargnent une INFÉRENCE : la Kinect calcule tout dans le pont
// quoi qu'on demande. Après un détour par la webcam, le laboratoire gardait
// « modèles actifs : pose » et le rapport annonçait « main : 0 / 21 · visage :
// 0 / 468 » alors que le capteur envoyait les deux — un réglage de
// performance devenu une panne apparente.
await page.evaluate(() => window.jarvis.inputs.setActiveTrackers(
    { hands: false, face: false, pose: true }));
await page.waitForTimeout(1200);

const malgreCoupure = await page.evaluate(() => {
    const j = window.jarvis.inputs.players[0];
    return {
        main: j?.hand?.raw?.length || 0,
        visage: j?.face?.raw?.length || 0,
        pose: j?.pose?.raw?.length || 0
    };
});
if (!malgreCoupure.main || !malgreCoupure.visage) {
    throw new Error('familles coupées sous Kinect : '
        + `main ${malgreCoupure.main} · visage ${malgreCoupure.visage} `
        + '— le pont les envoie pourtant');
}
console.log(`✓ sous Kinect, couper une famille n'enlève rien `
    + `(main ${malgreCoupure.main} · visage ${malgreCoupure.visage} points)`);

console.log('\n✅ TOUT PASSE');
} finally {
    await browser.close();
}
