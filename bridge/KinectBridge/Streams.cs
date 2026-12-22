using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using Microsoft.Kinect;

namespace KinectBridge
{
    /// <summary>
    /// FLUX D'IMAGES : COULEUR ET PROFONDEUR
    ///
    /// La Kinect produit du 1920×1080 en BGRA à 30 Hz, soit près de
    /// 250 Mo par seconde. Rien de tout cela ne peut traverser une
    /// WebSocket : on réduit et on encode en JPEG avant d'émettre.
    ///
    /// L'encodage a lieu dans le gestionnaire de trame, mais cadencé : une
    /// image sur deux ou trois suffit à un écran de diagnostic, et le reste
    /// est jeté sans être encodé. Encoder les trente aurait coûté plus cher
    /// que tout le suivi du squelette réuni — or le pont tourne sur la
    /// machine qu'on cherche précisément à soulager.
    /// </summary>
    internal sealed class ImageStream
    {
        private static readonly ImageCodecInfo JpegCodec =
            ImageCodecInfo.GetImageEncoders().First(codec => codec.FormatID == ImageFormat.Jpeg.Guid);

        private readonly EncoderParameters _encoderParams;
        private readonly int _outWidth;
        private readonly int _outHeight;
        private readonly double _minInterval;

        private readonly object _gate = new object();
        private byte[] _latest;
        private long _version;
        private DateTime _lastEncoded = DateTime.MinValue;

        public ImageStream(int outWidth, int outHeight, long quality, double maxFps)
        {
            _outWidth = outWidth;
            _outHeight = outHeight;
            _minInterval = 1000.0 / maxFps;

            _encoderParams = new EncoderParameters(1);
            _encoderParams.Param[0] = new EncoderParameter(Encoder.Quality, quality);
        }

        public long Version { get { lock (_gate) return _version; } }
        public long Encoded { get; private set; }

        /// <summary>Dernier JPEG, ou null si rien n'a encore été encodé.</summary>
        public byte[] Take(ref long seen)
        {
            lock (_gate)
            {
                if (_latest == null || _version == seen) return null;
                seen = _version;
                return _latest;
            }
        }

        /// <summary>Faut-il encoder cette image, ou la laisser passer ?</summary>
        public bool Due()
        {
            DateTime now = DateTime.UtcNow;
            if ((now - _lastEncoded).TotalMilliseconds < _minInterval) return false;

            _lastEncoded = now;
            return true;
        }

        public void Publish(Bitmap source)
        {
            using (Bitmap small = new Bitmap(_outWidth, _outHeight))
            {
                using (Graphics graphics = Graphics.FromImage(small))
                {
                    // Bilinéaire plutôt que bicubique : à cette réduction la
                    // différence ne se voit pas, et elle coûte trois fois moins.
                    graphics.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.Bilinear;
                    graphics.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.Half;
                    graphics.DrawImage(source, 0, 0, _outWidth, _outHeight);
                }

                using (MemoryStream stream = new MemoryStream())
                {
                    small.Save(stream, JpegCodec, _encoderParams);
                    byte[] bytes = stream.ToArray();

                    lock (_gate)
                    {
                        _latest = bytes;
                        _version++;
                    }
                    Encoded++;
                }
            }
        }
    }

    /// <summary>Conversion des trames brutes de la Kinect en images GDI+.</summary>
    internal static class FrameImages
    {
        /// <summary>
        /// BGRA de la Kinect → bitmap. L'ordre des octets est celui que GDI+
        /// attend pour Format32bppRgb, donc une simple recopie suffit.
        /// </summary>
        public static Bitmap FromColor(byte[] pixels, int width, int height)
        {
            Bitmap bitmap = new Bitmap(width, height, PixelFormat.Format32bppRgb);
            BitmapData data = bitmap.LockBits(
                new Rectangle(0, 0, width, height), ImageLockMode.WriteOnly, PixelFormat.Format32bppRgb);

            try
            {
                Marshal.Copy(pixels, 0, data.Scan0, pixels.Length);
            }
            finally
            {
                bitmap.UnlockBits(data);
            }
            return bitmap;
        }

        /// <summary>
        /// Profondeur (millimètres sur 16 bits) → niveaux de gris.
        ///
        /// La plage utile est bornée : au-delà de la portée du capteur les
        /// valeurs sont du bruit ou des zéros, et les étaler sur toute
        /// l'échelle écraserait le contraste là où se tient le joueur. Le
        /// proche est clair, le lointain sombre, le hors-portée noir.
        /// </summary>
        public static Bitmap FromDepth(ushort[] depths, int width, int height, ushort min, ushort max)
        {
            Bitmap bitmap = new Bitmap(width, height, PixelFormat.Format24bppRgb);
            BitmapData data = bitmap.LockBits(
                new Rectangle(0, 0, width, height), ImageLockMode.WriteOnly, PixelFormat.Format24bppRgb);

            try
            {
                int stride = data.Stride;
                byte[] row = new byte[stride];
                float span = Math.Max(1, max - min);

                for (int y = 0; y < height; y++)
                {
                    int lineStart = y * width;
                    for (int x = 0; x < width; x++)
                    {
                        ushort depth = depths[lineStart + x];

                        byte value;
                        if (depth < min || depth > max)
                        {
                            value = 0;
                        }
                        else
                        {
                            value = (byte)(255 - (int)((depth - min) / span * 255));
                        }

                        int offset = x * 3;
                        row[offset] = value;
                        row[offset + 1] = value;
                        row[offset + 2] = value;
                    }
                    Marshal.Copy(row, 0, data.Scan0 + y * stride, stride);
                }
            }
            finally
            {
                bitmap.UnlockBits(data);
            }
            return bitmap;
        }
    }
}
