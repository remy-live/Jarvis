/**
 * FAUX PONT KINECT
 *
 * Émet le même JSON que bridge/KinectBridge, avec un squelette de synthèse.
 * Sert à deux choses : faire tourner les tests du côté web sans capteur, et
 * développer depuis une machine qui n'a ni Kinect ni Windows.
 *
 *     node tests/fake-bridge.mjs [port]
 *
 * La main droite décrit un cercle lent et se ferme une seconde sur deux,
 * de sorte que le pointage et le pincement se vérifient à l'œil.
 *
 * Le protocole WebSocket est implémenté à la main : seules la poignée de
 * main et les trames texte sortantes sont nécessaires, et le projet tient
 * à n'avoir aucune dépendance.
 */
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

const PORT = Number(process.argv[2]) || 8181;

/* --legacy imite le pont d'avant les flux d'images : il ignore le chemin
   demandé et renvoie du squelette partout, sans annoncer de version. Sert à
   vérifier que la page de test sait le reconnaître et le dire. */
const LEGACY = process.argv.includes('--legacy');
/** Constante du protocole, RFC 6455 §1.3. Vérifiée contre son vecteur de test. */
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Squelette debout, en coordonnées normalisées de l'image couleur. */
function skeleton(time) {
    // Main droite sur un cercle ; « droite » au sens de la personne, donc
    // à gauche dans l'image, comme la Kinect les rapporte.
    const angle = time * 1.2;
    const handX = 0.33 + Math.cos(angle) * 0.11;
    const handY = 0.42 + Math.sin(angle) * 0.14;

    const joints = {
        head: [0.5, 0.17],
        neck: [0.5, 0.24],
        spineShoulder: [0.5, 0.27],
        spineMid: [0.5, 0.40],
        spineBase: [0.5, 0.52],

        shoulderLeft: [0.60, 0.28], elbowLeft: [0.64, 0.40],
        wristLeft: [0.66, 0.50], handLeft: [0.67, 0.53],
        handTipLeft: [0.68, 0.56], thumbLeft: [0.645, 0.53],

        shoulderRight: [0.40, 0.28],
        elbowRight: [(0.40 + handX) / 2, (0.28 + handY) / 2],
        wristRight: [handX, handY + 0.03],
        handRight: [handX, handY],
        handTipRight: [handX, handY - 0.03],
        thumbRight: [handX + 0.025, handY],

        hipLeft: [0.555, 0.53], hipRight: [0.445, 0.53],
        kneeLeft: [0.56, 0.70], kneeRight: [0.44, 0.70],
        ankleLeft: [0.56, 0.87], ankleRight: [0.44, 0.87],
        footLeft: [0.57, 0.91], footRight: [0.43, 0.91]
    };

    const out = {};
    for (const [name, [rawNx, rawNy]] of Object.entries(joints)) {
        // Le vrai capteur rend un repère déjà inversé par rapport à celui de
        // MediaPipe — constaté sur la borne, où la borne doit le retourner.
        // Le squelette ci-dessus est écrit dans le repère intuitif (côté
        // droit de la personne à gauche de l'image, comme une photo), donc
        // on l'inverse ici pour imiter le capteur plutôt que l'intuition.
        const nx = 1 - rawNx + bruit();

        // Le squelette de la Kinect tremble comme ses points de visage :
        // c'est ce que le côté web doit amortir.
        const ny = rawNy + bruit();

        out[name] = {
            // Le repère métrique de la Kinect : approximé, personne ne le
            // lit côté web, mais le format doit être complet.
            x: Number(((nx - 0.5) * 1.6).toFixed(3)),
            y: Number(((0.5 - ny) * 1.6).toFixed(3)),
            z: 2.6,
            nx: Number(nx.toFixed(4)),
            ny: Number(ny.toFixed(4)),
            inferred: false
        };
    }
    return out;
}

/**
 * Visage de synthèse, au format de la trame Face du SDK : cinq points et
 * des verdicts à trois valeurs. Les expressions défilent pour que le côté
 * web soit éprouvé dans chaque état.
 */
/** Inclinaison imposée au visage de synthèse, en degrés. */
// Permet d'éprouver la perte de main : le capteur réel cesse régulièrement
// de voir une main qui sort du champ ou passe derrière le corps.
const MAINS_INTERMITTENTES = process.env.MAINS_INTERMITTENTES === '1';

// Le capteur réel voit parfois l'articulation « cou » d'un coup trop loin.
// Comme l'échelle du masque en dérive, une seule image suffit à envoyer le
// front et les joues dans le coin. Ce réglage reproduit ce pic.
const COU_INSTABLE = process.env.COU_INSTABLE === '1';

// Le moteur de visage rend parfois le nez sur l'origine. Comme c'est lui
// qui donne le centre du masque, tout ce qui en depend part dans le coin.
const NEZ_INVALIDE = process.env.NEZ_INVALIDE === '1';

// La Kinect ne mesure pas l'ecartement des levres : elle repond oui, non,
// peut-etre ou inconnu, et son avis change d'une image a l'autre autour du
// seuil. C'est ce papillonnement que ce reglage reproduit.
const BOUCHE_VACILLANTE = process.env.BOUCHE_VACILLANTE === '1';

// Le moteur de visage HD perd la figure souvent et longtemps : mesure sur la
// borne, 42 trous en cent secondes, le plus long 2119 ms. On reproduit ce
// regime - presence six secondes, absence deux - pour eprouver la retenue.
const VISAGE_INTERMITTENT = process.env.VISAGE_INTERMITTENT === '1';

// « Parfois le squelette bloque completement mais pas l'image. » La socket
// reste OUVERTE, les messages du squelette cessent, et le flux couleur
// continue. C'est ce regime que ce reglage reproduit, apres cinq secondes.
const SQUELETTE_MUET = process.env.SQUELETTE_MUET === '1';

// « Ca marque pont Kinect absent ; ca saute en fait. » Le pont a des TROUS
// passagers, pas une panne : une seconde de silence toutes les quatre, socket
// ouverte. La borne ne doit pas changer de source pour si peu.
const SQUELETTE_HOQUET = process.env.SQUELETTE_HOQUET === '1';

// « Haut les mains » : les deux mains a la meme hauteur, a un tremblement
// pres. C'est le cas ou l'hysteresis spatiale seule lache.
const MAINS_EGALES = process.env.MAINS_EGALES === '1';

const TILT_DEG = 12;

/**
 * Bruit injecté dans les points du capteur, en coordonnées normalisées.
 * 0,004 vaut environ huit pixels sur la largeur : l'ordre de grandeur du
 * tremblement observé sur le capteur. La tête et le visage de synthèse
 * étant par ailleurs immobiles, tout mouvement mesuré en sortie vient de ce
 * bruit, ce qui rend le lissage mesurable.
 */
const SENSOR_NOISE = 0.004;

/** Bruit déterministe, pour que deux exécutions se ressemblent. */
let graine = 1;
function bruit() {
    graine = (graine * 1103515245 + 12345) % 2147483648;
    return ((graine / 2147483648) * 2 - 1) * SENSOR_NOISE;
}

/** Facteur ramenant l'ordonnée normalisée à l'unité de l'abscisse (16/9). */
const Y_SQUARE = 9 / 16;

function face(time) {
    if (VISAGE_INTERMITTENT && (time % 8) >= 6) return null;
    const tete = { x: 0.5, y: 0.17 };
    const ecart = 0.035;
    const phase = Math.floor(time) % 4;

    // Même inversion que le squelette, pour imiter le capteur
    const nx = (x) => 1 - x;

    // Tête inclinée d'un angle connu, mesuré en PIXELS comme le fait le
    // capteur. Les coordonnées normalisées ne sont pas carrées : sans
    // correction d'aspect, le côté web lirait 1,78 fois cet angle.
    const rad = (TILT_DEG * Math.PI) / 180;

    // Le capteur semble réévaluer l'écart des yeux quand la mâchoire tombe
    // — c'est ce qui faisait changer le masque de taille à chaque bouche
    // ouverte sur la borne. On l'imite franchement, à 15 %, pour éprouver
    // la médiane qui doit l'absorber.
    const deforme = phase === 1 ? 0.85 : 1;
    const dx = ecart * deforme * Math.cos(rad);
    const dy = (ecart * deforme * Math.sin(rad)) / Y_SQUARE;

    const resultat = {
        // Vacillant : l'avis change presque a chaque image, comme le fait le
        // capteur autour de son seuil. La bouche doit rester OUVERTE dans la
        // phase 1 et FERMEE ailleurs, malgre ce bruit.
        mouthOpen: BOUCHE_VACILLANTE
            ? (Math.floor(time * 25) % 3 === 0 ? (phase === 1 ? 'no' : 'maybe')
                                               : (phase === 1 ? 'yes' : 'no'))
            : (phase === 1 ? 'yes' : 'no'),
        mouthMoved: phase === 1 ? 'yes' : 'no',
        leftEyeClosed: phase === 2 ? 'yes' : 'no',
        rightEyeClosed: phase === 2 ? 'maybe' : 'no',
        happy: phase === 3 ? 'yes' : 'no',
        lookingAway: 'no',
        // Un cinquième des images sans convergence, comme le vrai moteur
        fresh: Math.floor(time * 30) % 5 !== 0,
        points: {
            eyeLeft: { nx: Number((nx(tete.x + dx) + bruit()).toFixed(4)), ny: tete.y - 0.012 + dy + bruit() },
            eyeRight: { nx: Number((nx(tete.x - dx) + bruit()).toFixed(4)), ny: tete.y - 0.012 - dy + bruit() },
            nose: { nx: Number((nx(tete.x) + bruit()).toFixed(4)), ny: tete.y + 0.012 + bruit() },
            mouthCornerLeft: { nx: Number(nx(tete.x + ecart * 0.7).toFixed(4)), ny: tete.y + 0.045 },
            mouthCornerRight: { nx: Number(nx(tete.x - ecart * 0.7).toFixed(4)), ny: tete.y + 0.045 }
        },
        box: { nx: nx(tete.x + 0.05), ny: tete.y - 0.06, nw: 0.1, nh: 0.13 }
    };
    if (NEZ_INVALIDE && Math.floor(time * 3) % 8 === 5) {
        resultat.points.nose = { nx: 0, ny: 0 };
    }
    return resultat;
}

function frame(time) {
    const squelette = skeleton(time);

    // Une main qui disparaît une seconde sur trois : c'est le cas réel
    // quand elle sort du champ ou passe derrière le corps. Sans cela, on
    // ne peut pas éprouver ce que devient le pointeur à ce moment-là.
    if (MAINS_EGALES) {
        // Memes hauteurs, bruit de +/- 1 % : sous la marge de 3 %, donc
        // aucune bascule ne devrait etre decidee.
        const h = 0.28;
        const bruit = () => (Math.random() - 0.5) * 0.02;
        for (const cote of ['Left', 'Right']) {
            for (const nom of ['handTip', 'hand', 'wrist', 'thumb']) {
                const clef = nom + cote;
                if (squelette[clef]) squelette[clef] = { ...squelette[clef], ny: h + bruit() };
            }
        }
    }

    if (COU_INSTABLE && Math.floor(time * 2) % 7 === 3) {
        // Cou remonté vers le haut du cadre : la distance tête-cou triple.
        if (squelette.neck) squelette.neck = { ...squelette.neck, ny: 0.05 };
    }

    if (MAINS_INTERMITTENTES && Math.floor(time) % 3 === 2) {
        for (const nom of ['handTipLeft', 'handLeft', 'wristLeft', 'thumbLeft',
                           'handTipRight', 'handRight', 'wristRight', 'thumbRight']) {
            delete squelette[nom];
        }
    }

    return JSON.stringify({
        t: Date.now(),
        bodies: [{
            id: '72057594037927936',
            handLeft: 'open',
            // Une seconde sur deux : de quoi vérifier l'hystérésis en aval.
            handLeftConfidence: 'low',
            handRight: Math.floor(time) % 2 === 0 ? 'closed' : 'open',
            handRightConfidence: Math.floor(time) % 4 === 0 ? 'high' : 'low',
            face: face(time),
            joints: squelette
        }]
    });
}

/* ----- IMAGES DE SYNTHÈSE -----
   Le vrai pont envoie du JPEG encodé par System.Drawing. Ici on produit du
   PNG, que le navigateur décode tout aussi bien : zlib est livré avec Node,
   un encodeur JPEG ne l'est pas, et le but est de valider le transport et
   l'affichage, pas la compression. */

const CRC_TABLE = (() => {
    const table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c;
    }
    return table;
})();

function crc32(buffer) {
    let c = 0xffffffff;
    for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
}

/** @param {Buffer} rgb - width*height*3 octets */
function encodePng(rgb, width, height) {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;    // 8 bits par canal
    ihdr[9] = 2;    // couleur vraie, sans alpha

    // Chaque ligne est précédée de son octet de filtre, ici « aucun ».
    const raw = Buffer.alloc(height * (1 + width * 3));
    for (let y = 0; y < height; y++) {
        raw[y * (1 + width * 3)] = 0;
        rgb.copy(raw, y * (1 + width * 3) + 1, y * width * 3, (y + 1) * width * 3);
    }

    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr),
        chunk('IDAT', deflateSync(raw, { level: 3 })),
        chunk('IEND', Buffer.alloc(0))
    ]);
}

/** Mire animée : dégradé, repère de gauche, et une tache qui suit la main. */
function colorImage(time, width = 320, height = 180) {
    const rgb = Buffer.alloc(width * height * 3);
    const angle = time * 1.2;
    // Même inversion que le squelette : l'image doit s'accorder avec lui.
    const handX = (1 - (0.33 + Math.cos(angle) * 0.11)) * width;
    const handY = (0.42 + Math.sin(angle) * 0.14) * height;

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const i = (y * width + x) * 3;
            rgb[i] = 20 + (x / width) * 60;
            rgb[i + 1] = 26 + (y / height) * 40;
            rgb[i + 2] = 40;

            // Bande claire sur le bord gauche de l'image : si elle apparaît
            // à droite à l'écran, le miroir est actif.
            if (x < width * 0.04) { rgb[i] = 210; rgb[i + 1] = 180; rgb[i + 2] = 90; }

            if (Math.hypot(x - handX, y - handY) < 9) {
                rgb[i] = 240; rgb[i + 1] = 240; rgb[i + 2] = 240;
            }
        }
    }
    return encodePng(rgb, width, height);
}

/** Profondeur simulée : un cône clair au centre, noir sur les bords. */
function depthImage(time, width = 256, height = 212) {
    const rgb = Buffer.alloc(width * height * 3);
    const cx = width / 2;
    const cy = height / 2;
    const pulse = 0.8 + Math.sin(time) * 0.15;

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const d = Math.hypot(x - cx, y - cy) / (width * 0.45 * pulse);
            const value = d > 1 ? 0 : Math.round((1 - d) * 255);
            const i = (y * width + x) * 3;
            rgb[i] = value; rgb[i + 1] = value; rgb[i + 2] = value;
        }
    }
    return encodePng(rgb, width, height);
}

/** Trame texte sortante : ni masque ni fragmentation, le serveur n'en a pas besoin. */
function encode(text) {
    const payload = Buffer.from(text, 'utf8');
    const length = payload.length;

    let header;
    if (length < 126) {
        header = Buffer.from([0x81, length]);
    } else if (length < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x81;
        header[1] = 126;
        header.writeUInt16BE(length, 2);
    } else {
        header = Buffer.alloc(10);
        header[0] = 0x81;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(length), 2);
    }
    return Buffer.concat([header, payload]);
}

/** Trame binaire sortante, pour les images. */
function encodeBinary(payload) {
    let header;
    if (payload.length < 126) {
        header = Buffer.from([0x82, payload.length]);
    } else if (payload.length < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x82;
        header[1] = 126;
        header.writeUInt16BE(payload.length, 2);
    } else {
        header = Buffer.alloc(10);
        header[0] = 0x82;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    return Buffer.concat([header, payload]);
}

const server = createServer((req, res) => {
    res.writeHead(200, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*'
    });
    res.end(LEGACY
        ? '{"bridge":"kinect-fake","sensor":true}'
        : '{"bridge":"kinect-fake","version":2,"sensor":true}');
});

let clients = 0;

server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
        socket.destroy();
        return;
    }

    const accept = createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    clients++;
    console.log(`→ client connecté (${clients})`);

    const path = (req.url || '/').split('?')[0].replace(/\/$/, '') || '/';
    const started = Date.now();

    // Mêmes cadences que le vrai pont : 30 Hz pour le squelette, bien moins
    // pour les images, dont l'encodage coûte cher sur la borne.
    const squelette = { interval: 33, make: (t) => encode(frame(t)) };
    const plan = LEGACY ? squelette : ({
        '/color': { interval: 85, make: (t) => encodeBinary(colorImage(t)) },
        '/depth': { interval: 100, make: (t) => encodeBinary(depthImage(t)) }
    }[path] || squelette);

    console.log(`   flux ${path} à ${Math.round(1000 / plan.interval)} Hz`);

    const timer = setInterval(() => {
        if (socket.destroyed) {
            clearInterval(timer);
            return;
        }
        const age = (Date.now() - started) / 1000;
        // Socket ouverte, messages taris : le squelette seul se tait, la
        // couleur continue. On n'envoie rien plutot que de fermer.
        if (SQUELETTE_MUET && path === '/' && age > 5) return;
        if (SQUELETTE_HOQUET && path === '/' && age > 3 && (age % 4) >= 3) return;
        socket.write(plan.make(age));
    }, plan.interval);

    // « close » et « error » arrivent tous deux : sans ce verrou, le
    // compteur de clients descendait dans les négatifs.
    let stopped = false;
    const stop = () => {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
        clients--;
        console.log(`→ client déconnecté (${clients})`);
    };
    socket.on('close', stop);
    socket.on('error', stop);
});

// Sans hôte explicite, Node écoute en IPv4 et IPv6 : Chromium résout
// « localhost » en ::1 et ne trouvait rien sur 127.0.0.1 seul.
// Le vrai pont est un HttpListener .NET : il compare l'en-tête Host à ses
// préfixes et REFUSE un nom d'hôte qu'il n'a pas déclaré. Un faux pont qui
// accepte tout laisserait passer une page qui demande le mauvais nom — le
// défaut qui a fait croire le pont absent pendant que son squelette
// marchait. On reproduit donc la contrainte.
const HOTES_ACCEPTES = new Set(['localhost', '127.0.0.1']);
server.on('request', (req, res) => {
    const hote = String(req.headers.host || '').split(':')[0];
    if (!HOTES_ACCEPTES.has(hote)) {
        res.writeHead(400).end('400 Hôte non déclaré');
    }
});

server.listen(PORT, () => {
    console.log(`Faux pont Kinect${LEGACY ? ' (mode PÉRIMÉ)' : ''} sur ws://localhost:${PORT}/ — Ctrl+C pour arrêter.`);
});
