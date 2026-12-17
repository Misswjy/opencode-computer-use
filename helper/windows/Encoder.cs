using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Windows.Graphics;

internal static partial class Program
{
    // FLV gives the pipe explicit access-unit boundaries, AVC configuration and length-prefixed NALs.
    // Only the same config/params/sample protocol as the Swift helper is written to stdout.
    sealed class Encoder : IDisposable
    {
        readonly BinaryWriter output = new BinaryWriter(Console.OpenStandardOutput());
        readonly JavaScriptSerializer json = new JavaScriptSerializer();
        readonly Stopwatch clock = Stopwatch.StartNew();
        readonly string arguments;
        readonly int width, height, fps;
        int bitrate;
        string parameters;
        Process process;
        Task reader;

        public Encoder(SizeInt32 size, Rect crop, int fps, int maxWidth, int maxHeight)
        {
            this.fps = fps;
            int w = crop.Right - crop.Left, h = crop.Bottom - crop.Top;
            double scale = Math.Min(1, Math.Min((double)maxWidth / w, (double)maxHeight / h));
            width = (int)(w * scale) & ~1;
            height = (int)(h * scale) & ~1;
            if (width < 2 || height < 2) throw new InvalidOperationException("视频区域太小。");
            arguments = "-hide_banner -loglevel error -f rawvideo -pixel_format bgra -video_size " +
                size.Width + "x" + size.Height + " -framerate " + fps + " -i pipe:0 -an -vf crop=" +
                w + ":" + h + ":" + crop.Left + ":" + crop.Top + ",scale=" + width + ":" + height +
                ":flags=fast_bilinear -pix_fmt yuv420p -c:v libx264 -preset ultrafast -tune zerolatency " +
                "-profile:v baseline -level 3.1 -g " + fps + " -bf 0 -flush_packets 1 -flvflags no_duration_filesize -f flv ";
        }

        public void Write(byte[] pixels, int kbps, bool keyframe)
        {
            // ffmpeg CLI cannot change x264's bitrate or force an IDR on stdin. Reconfigure at a frame boundary.
            if (process == null || bitrate != kbps || keyframe)
            {
                CloseEncoder();
                bitrate = kbps;
                process = Process.Start(new ProcessStartInfo {
                    FileName = Environment.GetEnvironmentVariable("FFMPEG_PATH") ?? "ffmpeg.exe",
                    Arguments = arguments + "-b:v " + bitrate + "k pipe:1",
                    UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true
                });
                var video = process.StandardOutput.BaseStream;
                reader = Task.Run(() => {
                    using (var input = new BinaryReader(video)) ReadVideo(input);
                });
            }
            if (reader.IsCompleted)
            {
                reader.GetAwaiter().GetResult();
                throw new InvalidOperationException("ffmpeg 编码已结束。");
            }
            process.StandardInput.BaseStream.Write(pixels, 0, pixels.Length);
        }

        void Message(byte type, string data)
        {
            byte[] bytes = Encoding.UTF8.GetBytes(data);
            output.Write(IPAddress.HostToNetworkOrder(1 + bytes.Length));
            output.Write(type);
            output.Write(bytes);
        }

        void Parameters(byte[] data)
        {
            // AVCDecoderConfigurationRecord (after the five-byte FLV video header).
            if ((data[9] & 3) != 3) throw new InvalidDataException("需要 4 字节 AVC 长度前缀。");
            var sets = new List<string>();
            int offset = 10;
            for (int group = 0; group < 2; group++)
            {
                int count = data[offset++] & (group == 0 ? 31 : 255);
                for (int i = 0; i < count; i++)
                {
                    int length = (data[offset] << 8) | data[offset + 1];
                    offset += 2;
                    sets.Add(Convert.ToBase64String(data, offset, length));
                    offset += length;
                }
            }
            string next = json.Serialize(new { parameterSets = sets });
            if (parameters == null) Message(1, json.Serialize(new { codec = "h264", width, height, fps, bitrateKbps = bitrate }));
            if (parameters != next) Message(3, next);
            parameters = next;
        }

        void ReadVideo(BinaryReader input)
        {
            if (input.ReadBytes(13).Length != 13) throw new InvalidDataException("未收到 ffmpeg 视频头，请检查 libx264 支持。");
            byte[] header;
            while ((header = input.ReadBytes(11)).Length == 11)
            {
                int size = (header[1] << 16) | (header[2] << 8) | header[3];
                var data = input.ReadBytes(size);
                if (data.Length != size || input.ReadBytes(4).Length != 4) break;
                if (header[0] != 9 || size <= 5) continue;
                if (data[1] == 0) Parameters(data);
                if (data[1] != 1) continue;
                output.Write(IPAddress.HostToNetworkOrder(10 + size - 5));
                output.Write((byte)2);
                output.Write(IPAddress.HostToNetworkOrder(clock.Elapsed.Ticks / 10));
                output.Write((byte)((data[0] >> 4) == 1 ? 1 : 0));
                output.Write(data, 5, size - 5);
                output.Flush();
            }
        }

        void CloseEncoder()
        {
            if (process == null) return;
            using (var current = process)
            {
                process = null;
                current.StandardInput.Close();
                if (reader.IsFaulted && !current.HasExited) current.Kill();
                current.WaitForExit();
                reader.GetAwaiter().GetResult();
            }
        }

        public void Dispose()
        {
            CloseEncoder();
            output.Dispose();
        }
    }
}
