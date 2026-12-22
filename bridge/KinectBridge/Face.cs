using System;
using System.Globalization;
using System.Text;
using Microsoft.Kinect;
using Microsoft.Kinect.Face;

namespace KinectBridge
{
    /// <summary>
    /// TRAME VISAGE
    ///
    /// La trame « corps » n'en porte aucun : il faut une source distincte,
    /// une par corps suivi, rattachée à son identifiant à chaque image.
    ///
    /// Ce n'est pas le maillage de 468 points de MediaPipe. La Kinect livre
    /// cinq points — deux yeux, le nez, deux coins de bouche — et des
    /// verdicts d'expression calculés par le capteur : bouche ouverte, œil
    /// fermé, sourire, regard détourné. C'est assez pour un jeu de grimaces,
    /// pas pour plaquer un masque.
    ///
    /// Tout ce fichier dépend de Microsoft.Kinect.Face.dll et du dossier
    /// natif NuiDatabase. Le projet ne le compile que s'ils sont présents
    /// (voir KinectBridge.csproj) : sans eux le pont tourne sans visage
    /// plutôt que de refuser de démarrer.
    /// </summary>
    internal sealed class FaceTracker
    {
        private const FaceFrameFeatures Features =
            FaceFrameFeatures.BoundingBoxInColorSpace
            | FaceFrameFeatures.PointsInColorSpace
            | FaceFrameFeatures.MouthOpen
            | FaceFrameFeatures.MouthMoved
            | FaceFrameFeatures.LeftEyeClosed
            | FaceFrameFeatures.RightEyeClosed
            | FaceFrameFeatures.Happy
            | FaceFrameFeatures.LookingAway;

        private readonly FaceFrameSource[] _sources;
        private readonly FaceFrameReader[] _readers;

        /// <summary>
        /// Fragment JSON prêt à insérer, par place de corps. Le rendu a lieu
        /// ici pour que le reste du pont n'ait jamais à nommer un type de
        /// l'assemblage Face — sans quoi son absence le ferait échouer.
        /// </summary>
        private readonly string[] _json;

        public long Frames;

        public FaceTracker(KinectSensor sensor, int bodyCount)
        {
            _sources = new FaceFrameSource[bodyCount];
            _readers = new FaceFrameReader[bodyCount];
            _json = new string[bodyCount];

            for (int i = 0; i < bodyCount; i++)
            {
                _sources[i] = new FaceFrameSource(sensor, 0, Features);
                _readers[i] = _sources[i].OpenReader();

                int index = i;
                _readers[i].FrameArrived += (sender, e) => OnFace(index, e);
            }
        }

        /// <summary>
        /// Rattache chaque source au corps de même rang.
        ///
        /// Sans cet appel à chaque trame, les sources gardent l'identifiant
        /// d'un corps parti et ne rendent plus rien : c'est l'oubli classique
        /// de cette API.
        /// </summary>
        public void Follow(Body[] bodies)
        {
            for (int i = 0; i < _sources.Length; i++)
            {
                Body body = (bodies != null && i < bodies.Length) ? bodies[i] : null;
                ulong id = (body != null && body.IsTracked) ? body.TrackingId : 0UL;

                if (_sources[i].TrackingId != id)
                {
                    _sources[i].TrackingId = id;
                    _json[i] = null;
                }
            }
        }

        /// <summary>Fragment JSON du visage de ce rang, ou null.</summary>
        public string JsonFor(int index)
        {
            return (index >= 0 && index < _json.Length) ? _json[index] : null;
        }

        private void OnFace(int index, FaceFrameArrivedEventArgs e)
        {
            using (FaceFrame frame = e.FrameReference.AcquireFrame())
            {
                if (frame == null || !frame.IsTrackingIdValid)
                {
                    _json[index] = null;
                    return;
                }

                FaceFrameResult result = frame.FaceFrameResult;
                if (result == null)
                {
                    _json[index] = null;
                    return;
                }

                _json[index] = Render(result);
                Frames++;
            }
        }

        private static string Render(FaceFrameResult result)
        {
            StringBuilder json = new StringBuilder(420);
            json.Append('{');

            json.Append("\"mouthOpen\":\"").Append(Verdict(result, FaceProperty.MouthOpen)).Append('"');
            json.Append(",\"mouthMoved\":\"").Append(Verdict(result, FaceProperty.MouthMoved)).Append('"');
            json.Append(",\"leftEyeClosed\":\"").Append(Verdict(result, FaceProperty.LeftEyeClosed)).Append('"');
            json.Append(",\"rightEyeClosed\":\"").Append(Verdict(result, FaceProperty.RightEyeClosed)).Append('"');
            json.Append(",\"happy\":\"").Append(Verdict(result, FaceProperty.Happy)).Append('"');
            json.Append(",\"lookingAway\":\"").Append(Verdict(result, FaceProperty.LookingAway)).Append('"');

            json.Append(",\"points\":{");
            bool first = true;
            foreach (FacePointType type in new[]
            {
                FacePointType.EyeLeft, FacePointType.EyeRight, FacePointType.Nose,
                FacePointType.MouthCornerLeft, FacePointType.MouthCornerRight
            })
            {
                PointF point;
                if (!TryPoint(result, type, out point)) continue;

                if (!first) json.Append(',');
                first = false;

                json.Append('"').Append(Camel(type.ToString())).Append("\":{");
                json.Append("\"nx\":").Append(Num(point.X / Program.ColorWidth));
                json.Append(",\"ny\":").Append(Num(point.Y / Program.ColorHeight));
                json.Append('}');
            }
            json.Append('}');

            RectI box = result.FaceBoundingBoxInColorSpace;
            json.Append(",\"box\":{");
            json.Append("\"nx\":").Append(Num(box.Left / Program.ColorWidth));
            json.Append(",\"ny\":").Append(Num(box.Top / Program.ColorHeight));
            json.Append(",\"nw\":").Append(Num((box.Right - box.Left) / Program.ColorWidth));
            json.Append(",\"nh\":").Append(Num((box.Bottom - box.Top) / Program.ColorHeight));
            json.Append('}');

            json.Append('}');
            return json.ToString();
        }

        private static bool TryPoint(FaceFrameResult result, FacePointType type, out PointF point)
        {
            point = default(PointF);
            if (result.FacePointsInColorSpace == null) return false;
            if (!result.FacePointsInColorSpace.ContainsKey(type)) return false;

            Microsoft.Kinect.PointF raw = result.FacePointsInColorSpace[type];
            if (float.IsInfinity(raw.X) || float.IsNaN(raw.X)) return false;

            point = raw;
            return true;
        }

        /// <summary>
        /// La Kinect répond oui / non / peut-être / inconnu, et non un
        /// booléen. « Peut-être » est une information : l'écraser en non
        /// ferait disparaître les grimaces hésitantes, qui sont la matière
        /// même du jeu.
        /// </summary>
        private static string Verdict(FaceFrameResult result, FaceProperty property)
        {
            if (result.FaceProperties == null || !result.FaceProperties.ContainsKey(property)) return "unknown";

            switch (result.FaceProperties[property])
            {
                case DetectionResult.Yes: return "yes";
                case DetectionResult.No: return "no";
                case DetectionResult.Maybe: return "maybe";
                default: return "unknown";
            }
        }

        private static string Camel(string name)
        {
            if (string.IsNullOrEmpty(name)) return name;
            return char.ToLowerInvariant(name[0]) + name.Substring(1);
        }

        private static string Num(float value)
        {
            return value.ToString("0.####", CultureInfo.InvariantCulture);
        }
    }
}
