using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Threading;
using Windows.Graphics;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;
using Windows.Graphics.Imaging;
using Windows.Storage.Streams;

internal static partial class Program
{
    [ComImport, Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ICaptureItemInterop
    {
        IntPtr CreateForWindow(IntPtr window, ref Guid iid);
        IntPtr CreateForMonitor(IntPtr monitor, ref Guid iid);
    }

    [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(long point, uint flags);
    [DllImport("d3d11.dll", PreserveSig = false)]
    static extern void D3D11CreateDevice(IntPtr adapter, int type, IntPtr software, uint flags, IntPtr levels,
        int levelCount, int sdkVersion, out IntPtr device, out int level, IntPtr context);
    [DllImport("d3d11.dll", PreserveSig = false)]
    static extern void CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgi, out IntPtr device);

    static IDirect3DDevice CaptureDevice()
    {
        IntPtr d3d, dxgi, device;
        int level;
        D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out d3d, out level, IntPtr.Zero);
        var iid = new Guid("54EC77FA-1377-44E6-8C32-88FD5F44C84C");
        int result = Marshal.QueryInterface(d3d, ref iid, out dxgi);
        Marshal.Release(d3d);
        Marshal.ThrowExceptionForHR(result);
        CreateDirect3D11DeviceFromDXGIDevice(dxgi, out device);
        Marshal.Release(dxgi);
        var projected = (IDirect3DDevice)Marshal.GetObjectForIUnknown(device);
        Marshal.Release(device);
        return projected;
    }

    static GraphicsCaptureItem CaptureItem(IntPtr window)
    {
        var factory = (ICaptureItemInterop)WindowsRuntimeMarshal.GetActivationFactory(typeof(GraphicsCaptureItem));
        var iid = new Guid("79C3F95B-31F7-4EC2-A464-632EF5D30760");
        IntPtr item = window == IntPtr.Zero
            ? factory.CreateForMonitor(MonitorFromPoint(0, 1), ref iid)
            : factory.CreateForWindow(window, ref iid);
        var projected = (GraphicsCaptureItem)Marshal.GetObjectForIUnknown(item);
        Marshal.Release(item);
        return projected;
    }

    // WGC may include the invisible resize margins. Match the physical DWM rectangle used by Driver.
    static Rect CaptureBounds(IntPtr window, SizeInt32 size)
    {
        Rect full, frame;
        if (window == IntPtr.Zero)
            return new Rect { Right = size.Width, Bottom = size.Height };
        if (!GetWindowRect(window, out full) ||
            DwmGetWindowAttribute(window, ExtendedFrameBounds, out frame, Marshal.SizeOf(typeof(Rect))) != 0)
            throw new InvalidOperationException("无法核对窗口边界。");
        int w = frame.Right - frame.Left, h = frame.Bottom - frame.Top;
        if (size.Width == w && size.Height == h) return new Rect { Left = 1, Top = 1, Right = w - 1, Bottom = h - 1 };
        if (size.Width != full.Right - full.Left || size.Height != full.Bottom - full.Top ||
            frame.Left < full.Left || frame.Top < full.Top || frame.Right > full.Right || frame.Bottom > full.Bottom)
            throw new InvalidOperationException("窗口采集区域与 DWM 边界不匹配。");
        return new Rect { Left = frame.Left - full.Left + 1, Top = frame.Top - full.Top + 1,
            Right = frame.Right - full.Left - 1, Bottom = frame.Bottom - full.Top - 1 };
    }

    static volatile bool stopping;
    static int newBitrate, keyframe;

    static void StreamCommands()
    {
        string command;
        while ((command = Console.ReadLine()) != null && command != "quit")
        {
            int rate;
            if (command == "key") Interlocked.Exchange(ref keyframe, 1);
            if (command.StartsWith("bitrate ") && int.TryParse(command.Substring(8), out rate) && rate >= 200 && rate <= 12000)
                Interlocked.Exchange(ref newBitrate, rate);
        }
        stopping = true;
    }

    static void StreamVideo(string[] args)
    {
        try
        {
            bool display = args[0] == "stream-display";
            int first = display ? 2 : 3;
            if (args.Length != first + 4 || (display && args[1] != "primary"))
                throw new ArgumentException("无效的采集目标。");
            int pid = display ? 0 : int.Parse(args[1]);
            var window = display ? IntPtr.Zero : new IntPtr(long.Parse(args[2]));
            if (!display && (window == IntPtr.Zero || Identify(pid, null, window) == null || !Visible(window)))
                throw new InvalidOperationException("目标窗口不可见或归属不匹配。");
            int fps = int.Parse(args[first]), width = int.Parse(args[first + 1]), height = int.Parse(args[first + 2]);
            int bitrate = int.Parse(args[first + 3]);
            if (fps < 1 || fps > 30 || width < 320 || width > 1280 || height < 240 || height > 720 ||
                bitrate < 200 || bitrate > 12000) throw new ArgumentException("无效的编码参数。");
            if (!GraphicsCaptureSession.IsSupported()) throw new NotSupportedException("系统不支持 Windows Graphics Capture。");
            new Thread(StreamCommands) { IsBackground = true }.Start();
            CaptureFrames(window, pid, fps, width, height, bitrate);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("Windows 视频采集失败：" + error.GetBaseException().Message);
            Environment.ExitCode = 1;
        }
    }

    static void CaptureFrames(IntPtr window, int pid, int fps, int maxWidth, int maxHeight, int bitrate)
    {
        var item = CaptureItem(window);
        var size = item.Size;
        var bounds = CaptureBounds(window, size);
        var pixels = new byte[checked(size.Width * size.Height * 4)];
        var buffer = new Windows.Storage.Streams.Buffer((uint)pixels.Length);
        bool received = false;
        using (var device = CaptureDevice())
        using (var frameReady = new AutoResetEvent(false))
        using (var pool = Direct3D11CaptureFramePool.CreateFreeThreaded(device,
            DirectXPixelFormat.B8G8R8A8UIntNormalized, 2, size))
        using (var session = pool.CreateCaptureSession(item))
        using (var encoder = new Encoder(size, bounds, fps, maxWidth, maxHeight))
        {
            pool.FrameArrived += (sender, args) =>
            {
                try { frameReady.Set(); } catch (ObjectDisposedException) { }
            };
            session.IsCursorCaptureEnabled = false;
            session.StartCapture();
            while (!stopping)
            {
                bool signaled = frameReady.WaitOne(25);
                int owner;
                if (window != IntPtr.Zero && (!Visible(window) || GetWindowThreadProcessId(window, out owner) == 0 || owner != pid))
                    throw new InvalidOperationException("目标窗口已关闭、隐藏或更换。");
                bool changed = false;
                if (signaled)
                {
                    // 一次唤醒只编码最新画面，避免积压和重复编码静态帧。
                    while (true)
                    {
                        using (var frame = pool.TryGetNextFrame())
                        {
                            if (frame == null) break;
                            if (frame.ContentSize.Width != size.Width || frame.ContentSize.Height != size.Height)
                                throw new InvalidOperationException("采集区域尺寸已改变，请重新观察并启动视频流。");
                            var copy = SoftwareBitmap.CreateCopyFromSurfaceAsync(frame.Surface);
                            using (var ready = new ManualResetEventSlim())
                            {
                                copy.Completed = delegate { ready.Set(); };
                                ready.Wait();
                                using (var bitmap = copy.GetResults()) bitmap.CopyToBuffer(buffer);
                            }
                            copy.Close();
                            using (var reader = DataReader.FromBuffer(buffer)) reader.ReadBytes(pixels);
                            received = true;
                            changed = true;
                        }
                    }
                }
                bool wantKey = Interlocked.Exchange(ref keyframe, 0) != 0;
                // 静态窗口不主动编码重复帧；新接收端请求关键帧时用缓存画面补发一次。
                if (received && (changed || wantKey))
                {
                    int next = Interlocked.Exchange(ref newBitrate, 0);
                    if (next != 0) bitrate = next;
                    encoder.Write(pixels, bitrate, wantKey);
                }
            }
        }
    }
}
