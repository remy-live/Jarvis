/**
 * LE MENU DOIT SE PILOTER À LA MAIN
 *
 * « Il faudrait pouvoir sélectionner les jeux avec la main. »
 *
 * Le menu demandait les mains à l'InputSystem et affichait « pointez une
 * carte et gardez la main immobile », mais n'avait pas de boucle `update`
 * et ne lisait jamais le curseur : il était navigable au clavier seul.
 *
 * On substitue le joueur pour poser la main où l'on veut — le faux pont,
 * lui, suit une animation fixe. Le reste du chemin est le vrai : même
 * `update`, même recherche d'élément, même validation.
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

const navigateur = await chromium.launch({ args: ['--no-sandbox'] });
const page = await navigateur.newPage({ viewport: { width: 1280, height: 800 } });
const erreurs = [];
page.on('pageerror', (e) => erreurs.push(e.message));

/** Pose une main immobile au centre du énième élément cliquable. */
async function poserLaMainSur(selecteur, pince = false) {
    return page.evaluate(({ selecteur, pince }) => {
        const el = document.querySelector(selecteur);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const faux = {
            detected: true, type: 'hand',
            x: r.left + r.width / 2, y: r.top + r.height / 2,
            isClicking: pince,
            indexTip: { x: r.left + r.width / 2, y: r.top + r.height / 2 },
            handCenter: { x: r.left + r.width / 2, y: r.top + r.height / 2 }
        };
        // Le même objet est vu par la boucle du moteur ET par le menu : on
        // éprouve donc le chemin réel, pas une copie.
        //
        // Le mutateur vide est indispensable : l'InputSystem réassigne
        // `players` à chaque image, et affecter un accesseur sans mutateur
        // lève une TypeError en module strict — la boucle entière tombait.
        Object.defineProperty(window.jarvis.inputs, 'players', {
            configurable: true,
            get: () => [faux, { detected: false }],
            set: () => {}
        });
        window.__faux = faux;
        return { x: faux.x, y: faux.y, texte: el.textContent.trim().slice(0, 30) };
    }, { selecteur, pince });
}

await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.jarvis?.engine?.registry && window.jarvis?.inputs,
    null, { timeout: 90000 });
// On ESPIONNE le lancement au lieu d'attendre qu'un autre jeu démarre :
// le menu est responsable d'appeler `loadGame` avec le bon identifiant, pas
// de la bonne initialisation du jeu suivant, qui dépend de WebGL et de la
// machine. Mêler les deux ferait échouer cette épreuve pour une raison
// étrangère à ce qu'elle mesure.
await page.evaluate(() => {
    const moteur = window.jarvis.engine;
    const vrai = moteur.loadGame.bind(moteur);
    window.__lancements = [];
    moteur.loadGame = (id) => {
        // La jauge atteinte au moment de valider distingue un pincement d'un
        // maintien : le temps réel ne le dirait pas, le navigateur bridant
        // ses images quand rien n'est affiché.
        const cible = document.querySelector('.is-targeted');
        window.__lancements.push({
            id, jauge: cible ? parseFloat(cible.style.getPropertyValue('--dwell') || '0') : null
        });
        if (id === 'menu_holo') return vrai(id);
        return undefined;        // on ne démarre pas réellement le jeu
    };
    moteur.loadGame('menu_holo');
});
await page.waitForFunction(() => document.querySelector('.menu .card'), null, { timeout: 20000 });
console.log('✓ menu affiché');

// --- 1. La main désigne la carte qu'elle survole ---
const pose = await poserLaMainSur('.menu .card:nth-child(3)');
if (!pose) throw new Error('aucune carte à viser');

// On attend la DÉSIGNATION, pas un délai : sans affichage, le navigateur
// bride requestAnimationFrame, et une seconde de temps réel ne vaut qu'une
// fraction de seconde de `dt`. Un délai fixe mesurerait ce bridage.
await page.waitForFunction(() => document.querySelector('.menu .card.is-targeted'),
    null, { timeout: 15000 }).catch(() => {
        throw new Error("la carte sous la main n'est pas désignée");
    });
const vise = await page.evaluate(() =>
    document.querySelector('.menu .card.is-targeted')?.querySelector('.card__name')?.textContent);
console.log(`✓ la main désigne « ${vise} »`);

// --- 2. La jauge de maintien progresse ---
await page.waitForFunction(() => parseFloat(document.querySelector('.menu .card.is-targeted')
    ?.style.getPropertyValue('--dwell') || '0') > 0, null, { timeout: 15000 })
    .catch(() => { throw new Error('la jauge de maintien ne progresse pas'); });
const jauge = await page.evaluate(() =>
    parseFloat(document.querySelector('.menu .card.is-targeted')
        ?.style.getPropertyValue('--dwell') || '0'));
console.log(`✓ jauge de maintien à ${(jauge * 100).toFixed(0)} %`);

// --- 3. Le maintien lance le jeu ---
await page.waitForFunction(() =>
    window.__lancements.some((l) => l.id !== 'menu_holo'), null, { timeout: 30000 })
    .catch(() => { throw new Error('garder la main immobile une seconde ne lance rien'); });

const parMaintien = await page.evaluate(() =>
    window.__lancements.find((l) => l.id !== 'menu_holo'));

// Et c'est bien le MAINTIEN qui a validé, pas un pincement fortuit : la
// jauge doit avoir atteint son terme.
if (!(parMaintien.jauge >= 0.9)) {
    throw new Error(`jauge à ${((parMaintien.jauge ?? 0) * 100).toFixed(0)} % : `
        + "ce n'est pas le maintien qui a lancé");
}
console.log(`✓ le maintien a lancé « ${parMaintien.id} » `
    + `(jauge au terme : ${(parMaintien.jauge * 100).toFixed(0)} %)`);

// --- 4. Le pincement lance sans attendre ---
await page.evaluate(() => {
    delete window.jarvis.inputs.players;
    window.__lancements = [];
    window.__jaugeAuLancement = null;
    window.jarvis.engine.loadGame('menu_holo');
});
await page.waitForFunction(() => document.querySelector('.menu .card'), null, { timeout: 20000 });

// LA MAIN ARRIVE OUVERTE, puis pince.
//
// Pincer dès l'arrivée ne compte pas, et c'est voulu : le curseur n'est
// armé qu'après `armDelay`, pour qu'une main refermée en quittant un jeu ne
// relance pas aussitôt le suivant. On attend donc d'être désigné, ce qui
// prouve l'armement, avant de fermer la main.
// Le maintien est rendu INATTEIGNABLE le temps de cette épreuve : sans
// affichage, le navigateur donne si peu d'images que la seconde de maintien
// s'écoule en quelques-unes, et aucun chronomètre ne distinguerait plus un
// pincement d'un maintien. Vingt secondes de maintien ne peuvent pas
// aboutir : si le jeu part, c'est le pincement.
await page.evaluate(() => { window.jarvis.engine.cursor.dwellTime = 20000; });

await poserLaMainSur('.menu .card:nth-child(2)', false);
await page.waitForFunction(() => document.querySelector('.menu .card.is-targeted'),
    null, { timeout: 15000 });

// On attend l'ARMEMENT avant de fermer la main. Un front de pincement
// survenu avant est consommé sans rien déclencher — la protection qui
// empêche une main revenue repliée de relancer un jeu — et il faudrait
// alors rouvrir la main pour en produire un autre.
await page.waitForFunction(() => window.jarvis.engine.cursor.isArmed,
    null, { timeout: 15000 });
await page.evaluate(() => { window.__faux.isClicking = true; });

await page.waitForFunction(() =>
    window.__lancements.some((l) => l.id !== 'menu_holo'), null, { timeout: 15000 })
    .catch(() => { throw new Error('le pincement ne lance pas'); });

// Le pincement doit valider SANS attendre le maintien. Le temps réel ne le
// dirait pas, à cause du bridage : on lit la jauge atteinte, qui est en
// temps de jeu. Un pincement immédiat la laisse loin du bout.
const jaugeAuLancement = await page.evaluate(() =>
    window.__lancements.find((l) => l.id !== 'menu_holo')?.jauge ?? 0);
if (jaugeAuLancement > 0.6) {
    throw new Error(`jauge à ${(jaugeAuLancement * 100).toFixed(0)} % : `
        + 'ce serait le maintien, or il est réglé à vingt secondes');
}
console.log(`✓ le pincement lance sans attendre le maintien `
    + `(jauge à ${(jaugeAuLancement * 100).toFixed(0)} %)`);
await page.evaluate(() => { window.jarvis.engine.cursor.dwellTime = 1000; });

// --- 5. Main absente : rien ne se déclenche ---
await page.evaluate(() => {
    delete window.jarvis.inputs.players;
    window.__lancements = [];
    window.jarvis.engine.loadGame('menu_holo');
});
await page.waitForFunction(() => document.querySelector('.menu .card'), null, { timeout: 20000 });
await page.evaluate(() => {
    Object.defineProperty(window.jarvis.inputs, 'players', {
        configurable: true,
        get: () => [{ detected: false }, { detected: false }],
        set: () => {}
    });
});
// Assez de temps de jeu pour que deux maintiens aient pu aboutir.
await page.waitForTimeout(8000);
const parasites = await page.evaluate(() =>
    window.__lancements.filter((l) => l.id !== 'menu_holo').map((l) => l.id));
if (parasites.length) {
    throw new Error(`le menu a lancé ${parasites.join(', ')} sans main détectée`);
}
console.log('✓ sans main détectée, rien ne se déclenche');

if (erreurs.length) throw new Error(`erreurs console : ${erreurs.join(' · ')}`);
console.log('\n✅ TOUT PASSE');
await navigateur.close();
