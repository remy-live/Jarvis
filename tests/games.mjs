/**
 * TOUS LES JEUX, SUR ENTRÉE KINECT
 *
 * Aucun jeu n'était éprouvé automatiquement. C'est pourtant là qu'un défaut
 * s'est logé sans se voir : le masque de Grimaces lisait les points de joue
 * 234 et 454, que la Kinect ne renseigne pas, de sorte que sa largeur valait
 * zéro. Trouvé en lisant le code, par hasard.
 *
 * Ce test le cherche systématiquement. Chaque tableau de points est enveloppé
 * dans un mandataire qui note les indices lus ET leur visibilité au moment de
 * la lecture. Un indice lu dont la visibilité reste nulle tout du long est un
 * point que le jeu attend et que la source ne fournit pas — exactement le
 * défaut des joues, mais détecté au lieu d'être découvert.
 *
 * Exige le faux pont (node tests/fake-bridge.mjs 8181) et le serveur
 * (node scripts/serve.mjs 8123).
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
const SECONDES_PAR_JEU = Number(process.env.SECONDES_PAR_JEU || 4);

/**
 * Posé dans la page : enveloppe les tableaux de points lus par les jeux.
 *
 * Les objets joueur sont recréés à CHAQUE image par `update()`, donc poser
 * des accesseurs dessus ne survivrait pas à une frame. On se greffe sur leur
 * fabrique, seul point stable de la chaîne.
 */
function poserMouchard() {
    // `poseLandmarks` est la copie miroitée que lisent les jeux de pose :
    // l'oublier laissait Gardien, Statue et Flappy Squat passer à vide.
    const lectures = {
        hand: new Map(), pose: new Map(), face: new Map(), poseLandmarks: new Map()
    };
    window.__lectures = lectures;

    const envelopper = (tableau, kind) => new Proxy(tableau, {
        get(cible, prop, recepteur) {
            if (typeof prop === 'string' && /^\d+$/.test(prop)) {
                const index = Number(prop);
                const point = cible[index];
                const vu = lectures[kind].get(index) || { lu: 0, visible: 0 };
                vu.lu++;
                if (point && point.visibility > 0) vu.visible++;
                lectures[kind].set(index, vu);
            }
            return Reflect.get(cible, prop, recepteur);
        }
    });

    const poserAccesseurs = (joueur) => {
        for (const kind of ['hand', 'pose', 'face', 'poseLandmarks']) {
            let stock = joueur[kind];
            Object.defineProperty(joueur, kind, {
                configurable: true,
                get: () => stock,
                set: (valeur) => {
                    // Deux formes coexistent : un tableau nu (poseLandmarks)
                    // ou un objet qui en porte un sous « raw ».
                    if (Array.isArray(valeur)) stock = envelopper(valeur, kind);
                    else if (valeur && Array.isArray(valeur.raw)) {
                        stock = { ...valeur, raw: envelopper(valeur.raw, kind) };
                    } else stock = valeur;
                }
            });
        }
        return joueur;
    };

    const Systeme = window.jarvis.inputs.constructor;
    if (!Systeme.prototype.__originalCreate) {
        Systeme.prototype.__originalCreate = Systeme.prototype._createEmptyPlayer;
    }
    Systeme.prototype._createEmptyPlayer = function (...args) {
        return poserAccesseurs(Systeme.prototype.__originalCreate.apply(this, args));
    };
}

// Pour éprouver le mode clavier il faut qu'AUCUNE caméra ne réponde :
// avec la caméra simulée, la borne choisit la webcam et le clavier ne sert
// jamais.
const sansCamera = process.env.SOURCE_ATTENDUE === 'fallback';

const navigateur = await chromium.launch({
    args: [
        '--no-sandbox',
        '--autoplay-policy=no-user-gesture-required',
        ...(sansCamera ? [] : ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'])
    ]
});
const page = await navigateur.newPage({ viewport: { width: 1280, height: 800 } });

const incidents = [];
let jeuCourant = 'démarrage';
page.on('pageerror', (e) => incidents.push(`[${jeuCourant}] exception : ${e}`));
page.on('console', (m) => {
    const texte = m.text();
    if (m.type() !== 'error') return;
    if (/favicon|8181|XNNPACK|WebSocket|getUserMedia|NotFound|camera/i.test(texte)) return;
    incidents.push(`[${jeuCourant}] console : ${texte}`);
});

await page.goto(BASE, { waitUntil: 'domcontentloaded' });
// Sans caméra, l'amorçage s'arrête sur un écran qui explique la situation
// et attend un clic : le moteur ne tourne pas avant. Cet écran met plusieurs
// secondes à venir — le pont est d'abord cherché, puis la caméra.
if (sansCamera) {
    await page.waitForFunction(() => {
        const b = document.getElementById('boot-continue');
        return b && b.offsetParent !== null && /SOURIS/i.test(b.textContent);
    }, null, { timeout: 60000 });
    await page.click('#boot-continue');
    // `finishBoot` laisse 800 ms à l'écran pour s'effacer avant de démarrer.
    await page.waitForFunction(() => window.jarvis.engine?.stats?.fps > 0,
        null, { timeout: 30000 });
}

await page.waitForFunction(() => window.jarvis?.engine?.registry && window.jarvis?.inputs,
    null, { timeout: 90000 });

// Le mouchard est posé dans la page une fois pour toutes, puis rappelé avant
// chaque jeu : les accesseurs survivent aux changements de jeu, mais les
// compteurs doivent repartir de zéro.
await page.evaluate(`window.__poserMouchard = ${poserMouchard.toString()}`);

// Le test vaut pour toute source : ce qu'il vérifie, c'est que la source
// fournit tout ce que les jeux lisent. Kinect avec le faux pont, clavier
// sans lui — la seconde étant le mode de développement sans capteur.
const mode = await page.evaluate(() => window.jarvis.inputs.mode);
const ATTENDU = process.env.SOURCE_ATTENDUE;
if (ATTENDU && mode !== ATTENDU) {
    throw new Error(`mode ${mode} au lieu de ${ATTENDU} attendu`);
}
const libelle = { kinect: 'Kinect (faux pont)', vision: 'webcam + MediaPipe', fallback: 'clavier' };
console.log(`source : ${libelle[mode] || mode}\n`);

// Le clavier ne bouge pas tout seul : sans appuis, aucun jeu ne voit de
// joueur et le test se féliciterait d'un silence.
const auClavier = mode === 'fallback';
if (auClavier) {
    await page.keyboard.down('ArrowRight');
    await page.waitForTimeout(300);
}

const jeux = await page.evaluate(() => window.jarvis.engine.registry
    ? window.jarvis.engine.registry.getPlayable().map((g) => ({ id: g.id, name: g.name }))
    : []);

if (!jeux.length) throw new Error('aucun jeu listé par le registre');

const resultats = [];
for (const jeu of jeux) {
    jeuCourant = jeu.id;
    const avant = incidents.length;

    await page.evaluate((id) => {
        window.jarvis.engine.loadGame(id);
        window.__poserMouchard();
    }, jeu.id);

    if (auClavier) {
        // Quelques gestes pour que les détecteurs aient de quoi répondre
        for (const touche of ['ArrowLeft', 'ArrowUp', 'ArrowDown', 'ArrowRight']) {
            await page.keyboard.press(touche);
            await page.waitForTimeout(SECONDES_PAR_JEU * 250);
        }
    } else {
        await page.waitForTimeout(SECONDES_PAR_JEU * 1000);
    }

    const etat = await page.evaluate(() => {
        const lu = {};
        for (const [kind, carte] of Object.entries(window.__lectures)) {
            lu[kind] = [...carte.entries()].map(([index, v]) => ({ index, ...v }));
        }
        const j = window.jarvis.inputs.players[0];
        return {
            lu,
            vivant: !!window.jarvis.engine.currentState,
            nom: window.jarvis.engine.currentState?.name || null,
            detecte: j?.detected === true,
            position: Number.isFinite(j?.x) && Number.isFinite(j?.y)
        };
    });

    const manquants = [];
    for (const [kind, liste] of Object.entries(etat.lu)) {
        for (const point of liste) {
            if (point.lu > 0 && point.visible === 0) manquants.push(`${kind}[${point.index}]`);
        }
    }

    resultats.push({ ...jeu, ...etat, manquants, incidents: incidents.length - avant });

    const marque = (etat.vivant && etat.detecte && etat.position
        && !manquants.length && incidents.length === avant) ? '✓' : '✗';
    const lus = Object.values(etat.lu).reduce((n, l) => n + l.length, 0);
    console.log(`${marque} ${jeu.name.padEnd(22)} ${String(lus).padStart(3)} points lus`
        + (manquants.length ? `  ·  JAMAIS FOURNIS : ${manquants.slice(0, 6).join(' ')}` : '')
        + (etat.detecte ? '' : '  ·  joueur non détecté')
        + (incidents.length > avant ? `  ·  ${incidents.length - avant} incident(s)` : ''));

    await page.evaluate(() => window.jarvis.engine.loadGame('menu_holo'));
    await page.waitForTimeout(400);
}

console.log('');
const casses = resultats.filter((r) => !r.vivant || !r.detecte || !r.position);
const troues = resultats.filter((r) => r.manquants.length);

if (casses.length) {
    throw new Error(`jeux en panne : ${casses.map((r) => r.name).join(', ')}`);
}
console.log(`✓ ${resultats.length} jeux chargés, joueur détecté et positionné partout`);

if (troues.length) {
    const detail = troues.map((r) => `  ${r.name} : ${r.manquants.join(' ')}`).join('\n');
    throw new Error(`points lus mais jamais fournis par la Kinect :\n${detail}`);
}
console.log('✓ aucun point lu sans être fourni');

if (incidents.length) throw new Error(`incidents :\n  ${incidents.join('\n  ')}`);
console.log('✓ aucune exception ni erreur console');

console.log('\n✅ TOUT PASSE');
await navigateur.close();
