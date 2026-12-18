using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

// One click-through, non-activating layered window per monitor.
sealed class Glow : Form
{
    [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr window, uint affinity);
    [DllImport("user32.dll")] static extern bool UpdateLayeredWindow(IntPtr window, IntPtr dest, ref Point position,
        ref Size size, IntPtr source, ref Point origin, uint key, ref uint blend, uint flags);
    [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr bitmap);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr bitmap);
    [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
    [DllImport("dwmapi.dll")] static extern int DwmFlush();

    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams
    {
        get {
            var p = base.CreateParams;
            p.ExStyle |= 0x080800A0; // NOACTIVATE | LAYERED | TOOLWINDOW | TRANSPARENT
            return p;
        }
    }

    Glow(Rectangle screen)
    {
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        Bounds = screen;
        TopMost = true;
    }

    void Draw(bool foreground)
    {
        var color = foreground ? Color.FromArgb(255, 65, 65) : Color.FromArgb(45, 142, 255);
        string label = foreground ? "OpenCode 正在使用你的电脑，请不要操作" : "OpenCode 正在后台使用你的电脑，不影响你的使用";
        using (var surface = new Bitmap(Width, Height, PixelFormat.Format32bppPArgb))
        using (var g = Graphics.FromImage(surface))
        using (var font = new Font("Microsoft YaHei UI", 17, FontStyle.Bold, GraphicsUnit.Pixel))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            for (int i = 0; i < 36; i++)
            {
                double weight = Math.Pow(1 - i / 36.0, 3);
                using (var pen = new Pen(Color.FromArgb((int)((foreground ? 218 : 155) * weight), color)))
                    g.DrawRectangle(pen, i, i, Width - i * 2 - 1, Height - i * 2 - 1);
            }
            int w = (int)Math.Ceiling(g.MeasureString(label, font).Width) + 40;
            int x = (Width - w) / 2;
            using (var pill = new GraphicsPath())
            using (var dark = new SolidBrush(Color.FromArgb(235, 18, 20, 25)))
            using (var stroke = new Pen(color, 2))
            {
                pill.AddArc(x, 24, 46, 46, 90, 180);
                pill.AddArc(x + w - 46, 24, 46, 46, 270, 180);
                pill.CloseFigure();
                g.FillPath(dark, pill);
                g.DrawPath(stroke, pill);
                g.DrawString(label, font, Brushes.White, x + 20, 35);
            }
            IntPtr dc = CreateCompatibleDC(IntPtr.Zero);
            IntPtr bitmap = surface.GetHbitmap(Color.FromArgb(0));
            IntPtr old = SelectObject(dc, bitmap);
            var pos = Location;
            var size = Size;
            var origin = Point.Empty;
            uint blend = 0x01ff0000; // AC_SRC_ALPHA, constant opacity 255.
            bool ok = UpdateLayeredWindow(Handle, IntPtr.Zero, ref pos, ref size, dc, ref origin, 0, ref blend, 2);
            SelectObject(dc, old);
            DeleteObject(bitmap);
            DeleteDC(dc);
            if (!ok || !SetWindowDisplayAffinity(Handle, 0x11))
                throw new InvalidOperationException("无法显示或排除桌面操作提示。");
        }
        Show();
    }

    public static void Run()
    {
        var displays = new List<Glow>();
        var pointer = new PointerController();
        var renewed = Stopwatch.StartNew();
        bool foreground = false;
        Action clear = delegate {
            foreach (var view in displays) view.Dispose();
            displays.Clear();
            pointer.Hide();
        };
        using (var main = new Control())
        using (var timer = new System.Windows.Forms.Timer { Interval = 1000 })
        {
            main.CreateControl();
            timer.Tick += delegate { if (renewed.ElapsedMilliseconds > 12000) clear(); };
            timer.Start();
            new Thread(delegate() {
                string command;
                while ((command = Console.ReadLine()) != null)
                {
                    main.Invoke((Action)delegate {
                        renewed.Restart();
                        if (command == "off" || command == "hide") clear();
                        if (command == "background" || command == "foreground")
                        {
                            foreground = command == "foreground";
                            if (displays.Count == 0)
                                foreach (var screen in Screen.AllScreens) displays.Add(new Glow(screen.Bounds));
                            foreach (var view in displays) view.Draw(foreground);
                            pointer.SetForeground(foreground);
                        }
                        if (command.StartsWith("pointer ", StringComparison.Ordinal))
                        {
                            string[] parts = command.Split(' ');
                            double x, y;
                            if (parts.Length == 4 &&
                                double.TryParse(parts[1], NumberStyles.Float, CultureInfo.InvariantCulture, out x) &&
                                double.TryParse(parts[2], NumberStyles.Float, CultureInfo.InvariantCulture, out y))
                                pointer.Move(x, y, parts[3], foreground);
                        }
                        if (command != "renew") DwmFlush();
                    });
                    Console.WriteLine(command);
                }
                main.BeginInvoke((Action)Application.ExitThread);
            }) { IsBackground = true }.Start();
            Application.Run();
            clear();
            pointer.Dispose();
        }
    }
}

// Single small click-through layered window that follows the virtual pointer path.
sealed class CursorOverlay : Form
{
    public const int Size = 128;
    public const int TipX = 40;
    public const int TipY = 40;

    [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr window, uint affinity);
    [DllImport("user32.dll")] static extern bool UpdateLayeredWindow(IntPtr window, IntPtr dest, ref Point position,
        ref Size size, IntPtr source, ref Point origin, uint key, ref uint blend, uint flags);
    [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr bitmap);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr bitmap);
    [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);

    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams
    {
        get {
            var p = base.CreateParams;
            p.ExStyle |= 0x080800A0; // NOACTIVATE | LAYERED | TOOLWINDOW | TRANSPARENT
            return p;
        }
    }

    public CursorOverlay()
    {
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        Bounds = new Rectangle(0, 0, Size, Size);
        TopMost = true;
    }

    public void Render(double screenX, double screenY, double ripple, bool foreground)
    {
        using (var surface = new Bitmap(Size, Size, PixelFormat.Format32bppPArgb))
        using (var g = Graphics.FromImage(surface))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            Color accent = foreground ? Color.FromArgb(255, 80, 80) : Color.FromArgb(64, 166, 255);
            if (ripple >= 0 && ripple <= 1)
            {
                float radius = (float)(6 + ripple * 24);
                int alpha = (int)(220 * (1 - ripple));
                using (var pen = new Pen(Color.FromArgb(alpha, accent), 2.5f))
                    g.DrawEllipse(pen, TipX - radius, TipY - radius, radius * 2, radius * 2);
            }
            var points = new PointF[] {
                new PointF(TipX, TipY),
                new PointF(TipX, TipY + 24),
                new PointF(TipX + 6, TipY + 18),
                new PointF(TipX + 13, TipY + 32),
                new PointF(TipX + 19, TipY + 29),
                new PointF(TipX + 12, TipY + 15),
                new PointF(TipX + 21, TipY + 15),
            };
            using (var path = new GraphicsPath())
            using (var fill = new SolidBrush(Color.FromArgb(245, 18, 20, 24)))
            using (var pen = new Pen(Color.FromArgb(245, 255, 255, 255), 2f))
            {
                path.AddPolygon(points);
                g.FillPath(fill, path);
                g.DrawPath(pen, path);
            }
            IntPtr dc = CreateCompatibleDC(IntPtr.Zero);
            IntPtr bitmap = surface.GetHbitmap(Color.FromArgb(0));
            IntPtr old = SelectObject(dc, bitmap);
            var pos = new Point((int)Math.Round(screenX - TipX), (int)Math.Round(screenY - TipY));
            var size = new Size(Size, Size);
            var origin = Point.Empty;
            uint blend = 0x01ff0000; // AC_SRC_ALPHA, constant opacity 255.
            bool ok = UpdateLayeredWindow(Handle, IntPtr.Zero, ref pos, ref size, dc, ref origin, 0, ref blend, 2);
            SelectObject(dc, old);
            DeleteObject(bitmap);
            DeleteDC(dc);
            if (!ok) throw new InvalidOperationException("无法更新虚拟指针浮层。");
        }
        if (!Visible) Show();
        if (!SetWindowDisplayAffinity(Handle, 0x11))
            throw new InvalidOperationException("无法排除虚拟指针浮层的桌面采集。");
    }
}

sealed class PointerController : IDisposable
{
    readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval = 16 };
    readonly Stopwatch clock = Stopwatch.StartNew();
    CursorOverlay overlay;
    PointF? current;
    PointF start, target;
    long moveStarted = -1;
    long rippleStarted = -1;
    bool foreground;

    public PointerController()
    {
        timer.Tick += delegate { Tick(); };
    }

    void EnsureOverlay()
    {
        if (overlay != null) return;
        overlay = new CursorOverlay();
    }

    public void Move(double x, double y, string kind, bool fg)
    {
        foreground = fg;
        var next = new PointF((float)x, (float)y);
        long now = clock.ElapsedMilliseconds;
        if (current.HasValue)
        {
            start = current.Value;
            target = next;
            moveStarted = now;
            rippleStarted = -1;
        }
        else
        {
            current = next;
            moveStarted = -1;
            rippleStarted = now;
        }
        EnsureOverlay();
        Render(now);
        timer.Start();
    }

    public void SetForeground(bool fg)
    {
        if (foreground == fg) return;
        foreground = fg;
        if (current.HasValue) Render(clock.ElapsedMilliseconds);
    }

    void Tick()
    {
        long now = clock.ElapsedMilliseconds;
        if (moveStarted >= 0)
        {
            double progress = Math.Min(1, Math.Max(0, (now - moveStarted) / 160.0));
            double eased = 1 - Math.Pow(1 - progress, 3);
            current = new PointF(
                (float)(start.X + (target.X - start.X) * eased),
                (float)(start.Y + (target.Y - start.Y) * eased));
            if (progress >= 1)
            {
                current = target;
                moveStarted = -1;
                rippleStarted = now;
            }
        }
        Render(now);
        if (moveStarted < 0 && rippleStarted < 0) timer.Stop();
    }

    void Render(long now)
    {
        if (!current.HasValue || overlay == null) return;
        double ripple = -1;
        if (rippleStarted >= 0)
        {
            double progress = (now - rippleStarted) / 380.0;
            if (progress <= 1) ripple = progress;
            else rippleStarted = -1;
        }
        overlay.Render(current.Value.X, current.Value.Y, ripple, foreground);
    }

    public void Hide()
    {
        timer.Stop();
        if (overlay != null)
        {
            overlay.Close();
            overlay.Dispose();
            overlay = null;
        }
        current = null;
        moveStarted = -1;
        rippleStarted = -1;
    }

    public void Dispose()
    {
        timer.Dispose();
        Hide();
    }
}
