using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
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
        var renewed = Stopwatch.StartNew();
        Action clear = delegate {
            foreach (var view in displays) view.Dispose();
            displays.Clear();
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
                            if (displays.Count == 0)
                                foreach (var screen in Screen.AllScreens) displays.Add(new Glow(screen.Bounds));
                            foreach (var view in displays) view.Draw(command == "foreground");
                        }
                        if (command != "renew") DwmFlush();
                    });
                    Console.WriteLine(command);
                }
                main.BeginInvoke((Action)Application.ExitThread);
            }) { IsBackground = true }.Start();
            Application.Run();
            clear();
        }
    }
}
