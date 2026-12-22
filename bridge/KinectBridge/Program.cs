using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.Net;
using System.Net.WebSockets;
using System.Text;
using System.Runtime.CompilerServices;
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
        internal const float ColorWidth = 1920f;
        internal const float ColorHeight = 1080f;

        private const int DefaultPort = 8181;

        private static KinectSensor _sensor;
        private static CoordinateMapper _mapper;
        private static Body[] _bodies;

        // Flux d'images, encodés seulement si un client les demande : sur la
        // machine qu'on cherche à soulager, encoder dans le vide serait
        // absurde. Ils s'allument au premier abonné et s'éteignent avec le
        // dernier.
        private static ImageStream _color;
        private static ImageStream _depth;
        private static byte[] _colorPixels;
        private static ushort[] _depthData;
        private static int _colorWidth, _colorHeight, _depthWidth, _depthHeight;
        private static int _colorSubscribers, _depthSubscribers;

#if KINECT_FACE
        private static FaceTracker _faces;
#endif

        /// <summary>Plage de profondeur retenue, en millimètres.</summary>
        private const ushort DepthNear = 500;
        private const ushort DepthFar = 4500;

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
                // HttpListener compare l'en-tête Host au préfixe : sans cette
                // seconde entrée, une page qui demande 127.0.0.1 se voit
                // refuser alors que le port répond, et conclut que le pont
                // est absent.
                listener.Prefixes.Add("http://127.0.0.1:" + port + "/");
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

                // Deux causes très différentes, et le code d'erreur seul ne
                // dit rien à personne. La première est de loin la plus
                // fréquente : on oublie d'arrêter le pont avant de le
                // relancer, et l'ancien continue de répondre.
                Console.WriteLine("1. Un pont tourne déjà sur ce port. Fermez l'autre fenêtre (Ctrl+C),");
                Console.WriteLine("   ou terminez-le : taskkill /IM KinectBridge.exe /F");
                Console.WriteLine();
                Console.WriteLine("2. Windows refuse la réservation du port. Dans une invite ADMINISTRATEUR :");
                Console.WriteLine("   netsh http add urlacl url=http://localhost:" + port + "/ user=%USERNAME%");
                return 2;
            }

            Console.WriteLine("Capteur ouvert. En écoute sur :");
            Console.WriteLine("  ws://localhost:" + port + "/        squelettes (JSON)");
            Console.WriteLine("  ws://localhost:" + port + "/color   image couleur (JPEG)");
            Console.WriteLine("  ws://localhost:" + port + "/depth   profondeur (JPEG)");
            Console.WriteLine("Zone de test : http://localhost:8123/bridge/studio.html");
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

            OpenColor();
            OpenDepth();
            OpenFaces();

            _sensor.Open();

            // `IsAvailable` est encore faux juste après Open() : le capteur
            // met un instant à répondre. On lui laisse ce temps avant de
            // conclure à son absence.
            for (int i = 0; i < 40 && !_sensor.IsAvailable; i++) Thread.Sleep(100);

            return _sensor.IsAvailable;
        }

        private static void OpenColor()
        {
            FrameDescription description =
                _sensor.ColorFrameSource.CreateFrameDescription(ColorImageFormat.Bgra);

            _colorWidth = description.Width;
            _colorHeight = description.Height;
            _colorPixels = new byte[_colorWidth * _colorHeight * 4];

            // Réduit au seizième de la surface : largement de quoi voir ce que
            // regarde le capteur, pour une fraction du coût d'encodage.
            _color = new ImageStream(480, 270, 55L, 12);

            ColorFrameReader reader = _sensor.ColorFrameSource.OpenReader();
            reader.FrameArrived += (sender, e) =>
            {
                if (_colorSubscribers == 0 || !_color.Due()) return;

                using (ColorFrame frame = e.FrameReference.AcquireFrame())
                {
                    if (frame == null) return;
                    frame.CopyConvertedFrameDataToArray(_colorPixels, ColorImageFormat.Bgra);
                }

                using (Bitmap bitmap = FrameImages.FromColor(_colorPixels, _colorWidth, _colorHeight))
                {
                    _color.Publish(bitmap);
                }
            };
        }

        private static void OpenDepth()
        {
            FrameDescription description = _sensor.DepthFrameSource.FrameDescription;
            _depthWidth = description.Width;
            _depthHeight = description.Height;
            _depthData = new ushort[_depthWidth * _depthHeight];

            // La profondeur est déjà petite (512×424) : on la garde telle
            // quelle, c'est le contraste qui importe, pas la définition.
            _depth = new ImageStream(_depthWidth, _depthHeight, 60L, 10);

            DepthFrameReader reader = _sensor.DepthFrameSource.OpenReader();
            reader.FrameArrived += (sender, e) =>
            {
                if (_depthSubscribers == 0 || !_depth.Due()) return;

                using (DepthFrame frame = e.FrameReference.AcquireFrame())
                {
                    if (frame == null) return;
                    frame.CopyFrameDataToArray(_depthData);
                }

                using (Bitmap bitmap = FrameImages.FromDepth(
                    _depthData, _depthWidth, _depthHeight, DepthNear, DepthFar))
                {
                    _depth.Publish(bitmap);
                }
            };
        }

        /// <summary>
        /// Démarre le suivi de visage s'il est disponible.
        ///
        /// Isolée et sans insertion en ligne : les types de l'assemblage Face
        /// ne sont alors résolus qu'à l'appel, donc à l'intérieur du try. Un
        /// SDK Face absent laisse le pont tourner sans visage au lieu de
        /// l'empêcher de démarrer.
        /// </summary>
        [MethodImpl(MethodImplOptions.NoInlining)]
        private static void OpenFaces()
        {
#if KINECT_FACE
            try
            {
                _faces = new FaceTracker(_sensor, _sensor.BodyFrameSource.BodyCount);
                Console.WriteLine("Trame visage active (expressions et 5 points).");
            }
            catch (Exception error)
            {
                _faces = null;
                Console.WriteLine("Trame visage indisponible : " + error.Message);
                Console.WriteLine("  Le dossier NuiDatabase doit se trouver à côté de l'exécutable.");
            }
#else
            Console.WriteLine("Trame visage absente de cette compilation (SDK Face introuvable au build).");
#endif
        }

        private static void OnFrameArrived(object sender, BodyFrameArrivedEventArgs e)
        {
            using (BodyFrame frame = e.FrameReference.AcquireFrame())
            {
                if (frame == null) return;

                if (_bodies == null) _bodies = new Body[frame.BodyCount];
                frame.GetAndRefreshBodyData(_bodies);

#if KINECT_FACE
                // À refaire à chaque trame : sans cela les sources gardent
                // l'identifiant d'un corps parti et ne rendent plus rien.
                if (_faces != null) _faces.Follow(_bodies);
#endif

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
            for (int index = 0; index < bodies.Length; index++)
            {
                Body body = bodies[index];
                if (body == null || !body.IsTracked) continue;

                if (!firstBody) json.Append(',');
                firstBody = false;

                json.Append("{\"id\":\"").Append(body.TrackingId.ToString(CultureInfo.InvariantCulture)).Append('"');
                json.Append(",\"handLeft\":\"").Append(HandText(body.HandLeftState)).Append('"');
                json.Append(",\"handLeftConfidence\":\"").Append(ConfidenceText(body.HandLeftConfidence)).Append('"');
                json.Append(",\"handRight\":\"").Append(HandText(body.HandRightState)).Append('"');
                json.Append(",\"handRightConfidence\":\"").Append(ConfidenceText(body.HandRightConfidence)).Append('"');
#if KINECT_FACE
                string face = (_faces != null) ? _faces.JsonFor(index) : null;
                if (face != null) json.Append(",\"face\":").Append(face);
#endif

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
        /// État de main et confiance, rapportés séparément.
        ///
        /// Le pont les taisait tous deux quand la confiance n'était pas
        /// « haute ». Mauvaise idée : la Kinect ne l'annonce haute que dans
        /// de bonnes conditions, de sorte qu'une main ne se fermait presque
        /// jamais. Vouloir éviter une main qui se ferme seule avait produit
        /// une main qui ne se ferme pas, ce qui est plus gênant.
        ///
        /// Décider appartient au côté web, qui dispose déjà d'une hystérésis
        /// pour absorber le tremblement. Le pont rapporte, il n'arbitre pas.
        /// </summary>
        private static string HandText(HandState state)
        {
            switch (state)
            {
                case HandState.Open: return "open";
                case HandState.Closed: return "closed";
                case HandState.Lasso: return "lasso";
                case HandState.NotTracked: return "notTracked";
                default: return "unknown";
            }
        }

        private static string ConfidenceText(TrackingConfidence confidence)
        {
            return confidence == TrackingConfidence.High ? "high" : "low";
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
                        // La version permet à la page de test de reconnaître
                        // un pont périmé : sans elle, un ancien processus
                        // resté sur le port répond du squelette sur /color
                        // et rien ne le signale.
                        "{\"bridge\":\"kinect\",\"version\":2,\"streams\":[\"bodies\",\"color\",\"depth\"],\"sensor\":"
                        + (_sensor != null && _sensor.IsAvailable ? "true" : "false")
                        + ",\"frames\":" + Interlocked.Read(ref _frameCount) + "}");

                    context.Response.ContentType = "application/json";

                    // La page de test est servie sur un autre port : sans cet
                    // en-tête, son fetch est refusé. Les WebSockets, elles,
                    // ne sont pas soumises à cette règle — d'où des flux qui
                    // marchaient quand l'interrogation d'état échouait.
                    context.Response.AddHeader("Access-Control-Allow-Origin", "*");

                    context.Response.ContentLength64 = body.Length;
                    context.Response.OutputStream.Write(body, 0, body.Length);
                    context.Response.Close();
                    continue;
                }

                // Volontairement sans await : chaque client vit sa propre vie,
                // et une déconnexion ne doit pas bloquer les suivantes.
                string path = context.Request.Url.AbsolutePath.TrimEnd('/').ToLowerInvariant();
                Task ignored;

                if (path == "/color") ignored = ServeImages(context, _color, "couleur", v => Interlocked.Add(ref _colorSubscribers, v));
                else if (path == "/depth") ignored = ServeImages(context, _depth, "profondeur", v => Interlocked.Add(ref _depthSubscribers, v));
                else ignored = ServeClient(context);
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

        /// <summary>
        /// Diffuse un flux d'images en trames binaires.
        ///
        /// Le compteur d'abonnés commande l'encodage à la source : sans
        /// personne au bout, la Kinect continue de livrer ses images mais
        /// plus rien n'est converti.
        /// </summary>
        private static async Task ServeImages(
            HttpListenerContext context, ImageStream stream, string label, Action<int> countSubscriber)
        {
            WebSocket socket = null;
            countSubscriber(1);

            try
            {
                HttpListenerWebSocketContext wsContext =
                    await context.AcceptWebSocketAsync(null).ConfigureAwait(false);
                socket = wsContext.WebSocket;

                Console.WriteLine("→ flux " + label + " demandé");

                long seen = -1;
                while (socket.State == WebSocketState.Open)
                {
                    byte[] jpeg = stream.Take(ref seen);
                    if (jpeg != null)
                    {
                        await socket.SendAsync(
                            new ArraySegment<byte>(jpeg),
                            WebSocketMessageType.Binary, true, CancellationToken.None).ConfigureAwait(false);
                    }
                    await Task.Delay(15).ConfigureAwait(false);
                }
            }
            catch (Exception error)
            {
                Console.WriteLine("→ flux " + label + " perdu : " + error.Message);
            }
            finally
            {
                countSubscriber(-1);
                if (socket != null) socket.Dispose();
                Console.WriteLine("→ flux " + label + " arrêté");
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
                long lastColor = 0;
                long lastDepth = 0;

                while (true)
                {
                    Thread.Sleep(1000);

                    long frames = Interlocked.Read(ref _frameCount);
                    long published = Interlocked.Read(ref _publishedCount);
                    int tracked = CountTracked();

                    long color = _color != null ? _color.Encoded : 0;
                    long depth = _depth != null ? _depth.Encoded : 0;

                    Console.WriteLine(string.Format(
                        CultureInfo.InvariantCulture,
                        "{0} images/s · {1} envois/s · {2} corps · couleur {3}/s · profondeur {4}/s",
                        frames - lastFrames, published - lastPublished, tracked,
                        color - lastColor, depth - lastDepth));

                    lastFrames = frames;
                    lastPublished = published;
                    lastColor = color;
                    lastDepth = depth;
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
