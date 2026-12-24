/**
 * LANCEUR DE TOUTE LA BATTERIE
 *
 * Les suites n'ont pas les mêmes besoins, et l'ordre compte : le faux pont
 * Kinect, s'il répond, détourne la borne de la webcam — c'est le but du
 * pont, mais cela fait échouer les suites qui mesurent MediaPipe. Les lancer
 * à la main suppose de se rappeler lesquelles ; ce lanceur s'en charge.
 *
 *   node tests/run-all.mjs
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';

const PORT_WEB = Number(process.env.PORT_WEB || 8123);
const PORT_PONT = Number(process.env.PORT_PONT || 8181);

/** Vrai si quelque chose écoute déjà : inutile d'en lancer un second. */
function ecoute(port) {
    return new Promise((resolve) => {
        const prise = net.connect({ port, host: '127.0.0.1' });
        prise.on('connect', () => { prise.destroy(); resolve(true); });
        prise.on('error', () => resolve(false));
        setTimeout(() => { prise.destroy(); resolve(false); }, 700);
    });
}

const attendre = (ms) => new Promise((r) => setTimeout(r, ms));

async function attendrePort(port, present, limite = 12000) {
    const fin = Date.now() + limite;
    while (Date.now() < fin) {
        if (await ecoute(port) === present) return true;
        await attendre(250);
    }
    return false;
}

let serveur = null;
let pont = null;

function lancerFond(script, port, env = {}) {
    const enfant = spawn('node', [script, String(port)], {
        stdio: 'ignore', detached: false, env: { ...process.env, ...env }
    });
    enfant.unref?.();
    return enfant;
}

async function ouvrirPont() {
    if (await ecoute(PORT_PONT)) return;
    pont = lancerFond('tests/fake-bridge.mjs', PORT_PONT);
    if (!await attendrePort(PORT_PONT, true)) throw new Error('le faux pont n\'a pas démarré');
}

async function fermerPont() {
    if (pont) { pont.kill('SIGTERM'); pont = null; }
    if (!await attendrePort(PORT_PONT, false)) {
        throw new Error(`quelque chose écoute encore sur ${PORT_PONT} : arrêtez-le`);
    }
}

/** Lance une suite et renvoie son verdict sans interrompre les suivantes. */
async function suite(nom, fichier, env = {}) {
    process.stdout.write(`${nom.padEnd(18)}`);
    const depart = Date.now();
    const enfant = spawn('node', [fichier], {
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let sortie = '';
    enfant.stdout.on('data', (d) => { sortie += d; });
    enfant.stderr.on('data', (d) => { sortie += d; });

    const [code] = await once(enfant, 'close');
    const duree = ((Date.now() - depart) / 1000).toFixed(0);
    const ok = code === 0 && /TOUT PASSE/.test(sortie);
    console.log(`${ok ? '✅' : '❌'}  ${duree} s`);
    if (!ok) {
        const utiles = sortie.trim().split('\n').slice(-12).map((l) => `      ${l}`).join('\n');
        console.log(utiles);
    }
    return { nom, ok };
}

// ---------------------------------------------------------------------
const resultats = [];

try {
    if (!await ecoute(PORT_WEB)) {
        serveur = lancerFond('scripts/serve.mjs', PORT_WEB);
        if (!await attendrePort(PORT_WEB, true)) throw new Error('le serveur n\'a pas démarré');
        console.log(`serveur lancé sur ${PORT_WEB}\n`);
    } else {
        console.log(`serveur déjà en écoute sur ${PORT_WEB}\n`);
    }

    // --- Sans le pont : tout ce qui mesure la webcam ou le clavier ---
    await fermerPont();
    console.log('— pont Kinect arrêté —');
    resultats.push(await suite('menu', 'tests/menu.mjs'));
    resultats.push(await suite('panneau debug', 'tests/debug-panel.mjs'));
    resultats.push(await suite('délégué', 'tests/delegate.mjs'));
    resultats.push(await suite('jeux (clavier)', 'tests/games.mjs',
        { SOURCE_ATTENDUE: 'fallback' }));

    // --- Avec le pont : tout ce qui éprouve la Kinect ---
    await ouvrirPont();
    console.log('\n— pont Kinect lancé —');
    resultats.push(await suite('entrée Kinect', 'tests/kinect-input.mjs'));
    resultats.push(await suite('studio du pont', 'tests/studio.mjs'));
    resultats.push(await suite('laboratoire', 'tests/labo.mjs'));
    resultats.push(await suite('jeux (Kinect)', 'tests/games.mjs',
        { SOURCE_ATTENDUE: 'kinect' }));
    resultats.push(await suite('retour vidéo', 'tests/retour.mjs'));
    resultats.push(await suite('menu à la main', 'tests/menu-main.mjs'));
    resultats.push(await suite('joueur fantôme', 'tests/fantome.mjs'));
    resultats.push(await suite('qualité sous Kinect', 'tests/qualite-kinect.mjs'));
    resultats.push(await suite('gel de la page', 'tests/gel-page.mjs'));
    resultats.push(await suite('hors boucle', 'tests/hors-boucle.mjs'));

    // Le pointeur et le visage quand la source décroche. Il faut un pont
    // qui perde la main par moments : on relance le faux pont avec ce
    // réglage plutôt que de le simuler depuis la page.
    await fermerPont();
    pont = lancerFond('tests/fake-bridge.mjs', PORT_PONT,
        { MAINS_INTERMITTENTES: '1', NEZ_INVALIDE: '1', MAINS_EGALES: '1',
          BOUCHE_VACILLANTE: '1',
          VISAGE_INTERMITTENT: '1' });
    if (!await attendrePort(PORT_PONT, true)) throw new Error('le faux pont n\'a pas redémarré');
    console.log('\n— pont Kinect relancé : mains intermittentes, nez aberrant, mains a hauteur egale —');
    resultats.push(await suite('pointage & visage', 'tests/pointage.mjs'));
    resultats.push(await suite('bouche ouverte', 'tests/bouche.mjs'));

    // Un pont QUI A DES TROUS, socket ouverte : la borne ne doit ni changer
    // de source ni afficher de bandeau pour si peu. « Ca marque pont Kinect
    // absent ; ca saute en fait. »
    await fermerPont();
    pont = lancerFond('tests/fake-bridge.mjs', PORT_PONT, { SQUELETTE_HOQUET: '1' });
    if (!await attendrePort(PORT_PONT, true)) throw new Error('le faux pont n\'a pas redémarré');
    console.log('\n— pont Kinect relancé : squelette muet une seconde sur quatre —');
    resultats.push(await suite('pont à trous', 'tests/pont-hoquet.mjs'));
} finally {
    pont?.kill('SIGTERM');
    serveur?.kill('SIGTERM');
}

const echecs = resultats.filter((r) => !r.ok);
console.log(`\n${resultats.length - echecs.length} suite(s) sur ${resultats.length} au vert`);
if (echecs.length) {
    console.log(`échecs : ${echecs.map((r) => r.nom).join(', ')}`);
    process.exit(1);
}
console.log('\n✅ TOUT PASSE');
