using System;
using System.Collections.Generic;
using System.Globalization;
using System.Net;
using System.Net.WebSockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Kinect;

namespace KinectBridge
{
    /// <summary>
    /// PONT KINECT → NAVIGATEUR
    ///
    /// La Kinect v2 parle en transferts isochrones USB 3.0, que WebUSB ne
    /// sait pas faire : aucune page web ne l'atteindra jamais directement.
    /// Ce programme est le seul passage possible — il ouvre le capteur et
    /// rediffuse les squelettes en JSON sur une WebSocket locale.
    ///
    /// Il ne fait que ça. Pas de lissage, pas d'identité de joueur, pas de
    /// geste : tout cela existe déjà côté web et doit rester commun aux
    /// deux sources d'entrée. Un pont qui se mêlerait d'interpréter
    /// créerait une deuxième implémentation à maintenir — exactement le
    /// défaut qu'on cherche à ne pas reproduire.
    ///
    /// Les coordonnées sont normalisées dans le repère de l'image couleur
    /// (origine en haut à gauche, 0..1), le même que celui de MediaPipe, de
    /// sorte que le côté web n'ait rien à savoir du repère de la Kinect.
    /// L'effet miroir n'est PAS appliqué ici : il appartient à la couche
    /// d'entrée, qui l'applique déjà pour la webcam.
    /// </summary>
    internal static class Program
    {
        /// <summary>Définition de la caméra couleur de la Kinect v2, invariable.</summary>
        private const float ColorWidth = 1920f;
        private const float ColorHeight = 1080f;

        private const int DefaultPort = 8181;

        private static KinectSensor _sensor;
        private static CoordinateMapper _mapper;
        private static Body[] _bodies;

        /// <summary>
        /// Dernier instantané publié. Les clients y puisent au lieu de
        /// recevoir une file : un navigateur lent saute des images plutôt
        /// que de faire enfler la mémoire du pont.
        /// </summary>
        private static volatile string _snapshot = "{\"bodies\":[]}";
        private static long _frameCount;
        private static long _publishedCount;

        private static int Main(string[] args)
        {
            Console.OutputEncoding = Encoding.UTF8;
            int port = ReadPort(args);

            Console.WriteLine("=== PONT KINECT ===");

            if (!OpenSensor())
            {
                Console.WriteLine();
                Console.WriteLine("Aucun capteur Kinect trouvé.");
                Console.WriteLine("  · le SDK 2.0 est-il installé ?");
                Console.WriteLine("  · le bloc d'alimentation est-il branché sur le secteur ?");
                Console.WriteLine("  · « Kinect sensor devices » apparaît-il dans le Gestionnaire de périphériques ?");
                return 1;
            }

            HttpListener listener;
            try
            {
                listener = new HttpListener();
                listener.Prefixes.Add("http://localhost:" + port + "/");
                listener.Start();
            }
            catch (HttpListenerException error)
            {
                // Windows réserve les ports HTTP : sans droits, l'écoute est
                // refusée avec un code que rien n'explique. On donne la
                // commande qui débloque plutôt que le code d'erreur.
                Console.WriteLine();
                Console.WriteLine("Impossible d'écouter sur le port " + port + " : " + error.Message);
                Console.WriteLine();
                Console.WriteLine("Lancez ce programme en administrateur, ou réservez le port une fois pour toutes");
                Console.WriteLine("dans une invite administrateur :");
                Console.WriteLine();
                Console.WriteLine("    netsh http add urlacl url=http://localhost:" + port + "/ user=%USERNAME%");
                return 2;
            }

            Console.WriteLine("Capteur ouvert. En écoute sur ws://localhost:" + port + "/");
            Console.WriteLine("Page de test : http://localhost:8123/bridge/test.html");
            Console.WriteLine("Ctrl+C pour arrêter.");
            Console.WriteLine();

            StartStatusLoop();
            AcceptLoop(listener).GetAwaiter().GetResult();
            return 0;
        }

        private static int ReadPort(string[] args)
        {
            int port;
            if (args.Length > 0 && int.TryParse(args[0], out port) && port > 0 && port < 65536)
            {
                return port;
            }
            return DefaultPort;
        }

        // ==========================================================
        //  CAPTEUR
        // ==========================================================

        private static bool OpenSensor()
        {
            _sensor = KinectSensor.GetDefault();
            if (_sensor == null) return false;

            _mapper = _sensor.CoordinateMapper;
            _sensor.IsAvailableChanged += (s, e) =>
                Console.WriteLine(e.IsAvailable ? "→ capteur disponible" : "→ capteur INDISPONIBLE");

            BodyFrameReader reader = _sensor.BodyFrameSource.OpenReader();
            if (reader == null) return false;

            reader.FrameArrived += OnFrameArrived;
            _sensor.Open();

            // `IsAvailable` est encore faux juste après Open() : le capteur
            // met un instant à répondre. On lui laisse ce temps avant de
            // conclure à son absence.
            for (int i = 0; i < 40 && !_sensor.IsAvailable; i++) Thread.Sleep(100);

            return _sensor.IsAvailable;
        }

        private static void OnFrameArrived(object sender, BodyFrameArrivedEventArgs e)
        {
            using (BodyFrame frame = e.FrameReference.AcquireFrame())
            {
                if (frame == null) return;

                if (_bodies == null) _bodies = new Body[frame.BodyCount];
                frame.GetAndRefreshBodyData(_bodies);

                _snapshot = Serialize(_bodies);
                Interlocked.Increment(ref _frameCount);
            }
        }

        // ==========================================================
        //  SÉRIALISATION
        // ==========================================================

        /// <summary>
        /// JSON écrit à la main, sans bibliothèque.
        ///
        /// Le format est figé et minuscule ; une dépendance NuGet n'y
        /// apporterait rien et ajouterait une restauration de paquets qui
        /// peut échouer sur une borne mal connectée.
        /// </summary>
        private static string Serialize(Body[] bodies)
        {
            StringBuilder json = new StringBuilder(4096);
            json.Append("{\"t\":").Append(Stamp()).Append(",\"bodies\":[");

            bool firstBody = true;
            foreach (Body body in bodies)
            {
                if (body == null || !body.IsTracked) continue;

                if (!firstBody) json.Append(',');
                firstBody = false;

                json.Append("{\"id\":\"").Append(body.TrackingId.ToString(CultureInfo.InvariantCulture)).Append('"');
                json.Append(",\"handLeft\":\"").Append(HandText(body.HandLeftState, body.HandLeftConfidence)).Append('"');
                json.Append(",\"handRight\":\"").Append(HandText(body.HandRightState, body.HandRightConfidence)).Append('"');
                json.Append(",\"joints\":{");

                bool firstJoint = true;
                foreach (KeyValuePair<JointType, Joint> entry in body.Joints)
                {
                    Joint joint = entry.Value;
                    if (joint.TrackingState == TrackingState.NotTracked) continue;

                    if (!firstJoint) json.Append(',');
                    firstJoint = false;

                    AppendJoint(json, entry.Key, joint);
                }

                json.Append("}}");
            }

            json.Append("]}");
            return json.ToString();
        }

        private static void AppendJoint(StringBuilder json, JointType type, Joint joint)
        {
            CameraSpacePoint position = joint.Position;

            json.Append('"').Append(Camel(type.ToString())).Append("\":{");
            json.Append("\"x\":").Append(Num(position.X));
            json.Append(",\"y\":").Append(Num(position.Y));
            json.Append(",\"z\":").Append(Num(position.Z));

            // Projection dans l'image couleur, pour que le côté web reçoive
            // les mêmes coordonnées normalisées que MediaPipe. Le mapper
            // renvoie l'infini pour un point hors champ : sans cette garde,
            // le JSON contiendrait « Infinity », que JSON.parse refuse.
            ColorSpacePoint projected = _mapper.MapCameraPointToColorSpace(position);
            if (!float.IsInfinity(projected.X) && !float.IsInfinity(projected.Y)
                && !float.IsNaN(projected.X) && !float.IsNaN(projected.Y))
            {
                json.Append(",\"nx\":").Append(Num(projected.X / ColorWidth));
                json.Append(",\"ny\":").Append(Num(projected.Y / ColorHeight));
            }

            json.Append(",\"inferred\":")
                .Append(joint.TrackingState == TrackingState.Inferred ? "true" : "false");
            json.Append('}');
        }

        /// <summary>
        /// Un état de main dont la Kinect n'est pas sûre vaut mieux ignoré
        /// qu'accepté : côté jeu, une main qui se ferme toute seule est pire
        /// qu'une main qui ne se ferme pas.
        /// </summary>
        private static string HandText(HandState state, TrackingConfidence confidence)
        {
            if (confidence != TrackingConfidence.High) return "unknown";

            switch (state)
            {
                case HandState.Open: return "open";
                case HandState.Closed: return "closed";
                case HandState.Lasso: return "lasso";
                default: return "unknown";
            }
        }

        /// <summary>SpineBase → spineBase, pour suivre l'usage du côté web.</summary>
        private static string Camel(string name)
        {
            if (string.IsNullOrEmpty(name)) return name;
            return char.ToLowerInvariant(name[0]) + name.Substring(1);
        }

        /// <summary>
        /// Trois décimales suffisent au millimètre, et la culture est forcée :
        /// sur une machine française, "0,5" produirait un JSON invalide.
        /// </summary>
        private static string Num(float value)
        {
            return value.ToString("0.###", CultureInfo.InvariantCulture);
        }

        private static long Stamp()
        {
            return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
        }

        // ==========================================================
        //  WEBSOCKET
        // ==========================================================

        private static async Task AcceptLoop(HttpListener listener)
        {
            while (true)
            {
                HttpListenerContext context;
                try
                {
                    context = await listener.GetContextAsync().ConfigureAwait(false);
                }
                catch (Exception error)
                {
                    Console.WriteLine("Écoute interrompue : " + error.Message);
                    return;
                }

                if (!context.Request.IsWebSocketRequest)
                {
                    // Une requête ordinaire sert à vérifier que le pont tourne,
                    // depuis un navigateur ou en ligne de commande.
                    byte[] body = Encoding.UTF8.GetBytes(
                        "{\"bridge\":\"kinect\",\"sensor\":"
                        + (_sensor != null && _sensor.IsAvailable ? "true" : "false")
                        + ",\"frames\":" + Interlocked.Read(ref _frameCount) + "}");

                    context.Response.ContentType = "application/json";
                    context.Response.ContentLength64 = body.Length;
                    context.Response.OutputStream.Write(body, 0, body.Length);
                    context.Response.Close();
                    continue;
                }

                // Volontairement sans await : chaque client vit sa propre vie,
                // et une déconnexion ne doit pas bloquer les suivantes.
                Task ignored = ServeClient(context);
            }
        }

        private static async Task ServeClient(HttpListenerContext context)
        {
            WebSocket socket = null;
            try
            {
                HttpListenerWebSocketContext wsContext =
                    await context.AcceptWebSocketAsync(null).ConfigureAwait(false);
                socket = wsContext.WebSocket;

                Console.WriteLine("→ client connecté");

                string lastSent = null;
                while (socket.State == WebSocketState.Open)
                {
                    string current = _snapshot;

                    // Rien de neuf : inutile de réémettre le même squelette.
                    if (!ReferenceEquals(current, lastSent))
                    {
                        lastSent = current;
                        byte[] payload = Encoding.UTF8.GetBytes(current);
                        await socket.SendAsync(
                            new ArraySegment<byte>(payload),
                            WebSocketMessageType.Text, true, CancellationToken.None).ConfigureAwait(false);
                        Interlocked.Increment(ref _publishedCount);
                    }

                    // La Kinect produit 30 images par seconde ; aller plus vite
                    // ne ferait que brûler du processeur sur place.
                    await Task.Delay(8).ConfigureAwait(false);
                }
            }
            catch (Exception error)
            {
                Console.WriteLine("→ client perdu : " + error.Message);
            }
            finally
            {
                if (socket != null) socket.Dispose();
                Console.WriteLine("→ client déconnecté");
            }
        }

        // ==========================================================
        //  ÉTAT
        // ==========================================================

        /// <summary>
        /// Une ligne par seconde. Sans elle, un pont qui tourne sans rien
        /// voir est indiscernable d'un pont en panne.
        /// </summary>
        private static void StartStatusLoop()
        {
            Thread thread = new Thread(() =>
            {
                long lastFrames = 0;
                long lastPublished = 0;

                while (true)
                {
                    Thread.Sleep(1000);

                    long frames = Interlocked.Read(ref _frameCount);
                    long published = Interlocked.Read(ref _publishedCount);
                    int tracked = CountTracked();

                    Console.WriteLine(string.Format(
                        CultureInfo.InvariantCulture,
                        "{0} images/s · {1} envois/s · {2} corps suivi(s)",
                        frames - lastFrames, published - lastPublished, tracked));

                    lastFrames = frames;
                    lastPublished = published;
                }
            });

            thread.IsBackground = true;
            thread.Start();
        }

        private static int CountTracked()
        {
            Body[] bodies = _bodies;
            if (bodies == null) return 0;

            int count = 0;
            foreach (Body body in bodies)
            {
                if (body != null && body.IsTracked) count++;
            }
            return count;
        }
    }
}
