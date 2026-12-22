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

const PORT = Number(process.argv[2]) || 8181;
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
    for (const [name, [nx, ny]] of Object.entries(joints)) {
        out[name] = {
            // Le repère métrique de la Kinect : approximé, personne ne le
            // lit côté web, mais le format doit être complet.
            x: Number(((nx - 0.5) * 1.6).toFixed(3)),
            y: Number(((0.5 - ny) * 1.6).toFixed(3)),
            z: 2.2,
            nx: Number(nx.toFixed(4)),
            ny: Number(ny.toFixed(4)),
            inferred: false
        };
    }
    return out;
}

function frame(time) {
    return JSON.stringify({
        t: Date.now(),
        bodies: [{
            id: '72057594037927936',
            handLeft: 'open',
            // Une seconde sur deux : de quoi vérifier l'hystérésis en aval.
            handRight: Math.floor(time) % 2 === 0 ? 'closed' : 'open',
            joints: skeleton(time)
        }]
    });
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

const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"bridge":"kinect-fake","sensor":true}');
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

    const started = Date.now();
    const timer = setInterval(() => {
        if (socket.destroyed) {
            clearInterval(timer);
            return;
        }
        socket.write(encode(frame((Date.now() - started) / 1000)));
    }, 33);   // 30 Hz, comme le vrai capteur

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
server.listen(PORT, () => {
    console.log(`Faux pont Kinect sur ws://localhost:${PORT}/ — Ctrl+C pour arrêter.`);
});
