using System;
using System.Drawing;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

sealed class WindowPair : Form
{
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
    [DllImport("dwmapi.dll")] static extern int DwmFlush();

    static bool activated;
    int presses, downs, moves, ups, arrows, edits, shifted, shiftedDowns;
    Action<string> notify;
    readonly TextBox edit = new TextBox();
    readonly ListBox list = new ListBox();
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override void OnActivated(EventArgs e) { activated = true; base.OnActivated(e); }

    WindowPair(string id, Screen screen)
    {
        Rectangle area = screen.WorkingArea;
        Text = "OC Window " + id;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        Location = new Point(area.Left + 12, area.Top + (id == "A" ? 12 : 270));
        ClientSize = new Size(id == "A" ? 384 : Math.Min(1400, area.Width - 40), 190);
        BackColor = id == "A" ? Color.Lime : Color.Blue;
        var button = new Button { Text = "Action-" + id, Bounds = new Rectangle(12, 12, 120, 36) };
        button.Click += delegate { presses++; };
        Controls.Add(button);
        edit.AccessibleName = "Edit-" + id;
        edit.Bounds = new Rectangle(12, 56, 120, 26);
        edit.TextChanged += delegate { edits++; if (notify != null) notify("text"); };
        edit.KeyDown += delegate(object sender, KeyEventArgs e) {
            if (e.KeyCode != Keys.Left) return;
            arrows++;
            if (e.Shift) shifted++;
            if (notify != null) notify("arrow");
        };
        Controls.Add(edit);
        list.AccessibleName = "List-" + id;
        list.Bounds = new Rectangle(12, 90, 120, 88);
        for (int i = 0; i < 30; i++) list.Items.Add("Item-" + i);
        Controls.Add(list);
        MouseDown += delegate {
            downs++;
            if ((ModifierKeys & Keys.Shift) != 0) shiftedDowns++;
            if (notify != null) notify("down");
        };
        MouseUp += delegate { ups++; };
        Show();
        // Put the fixture behind normal windows without activating it.
        SetWindowPos(Handle, new IntPtr(1), 0, 0, 0, 0, 0x13);
    }

    protected override void WndProc(ref Message m)
    {
        // MouseEventArgs.Button uses global button state; the posted message carries its own MK_LBUTTON.
        if (m.Msg == 0x0200 && (m.WParam.ToInt64() & 1) != 0) moves++;
        base.WndProc(ref m);
    }

    object State(bool input = false)
    {
        return new { presses, text = edit.Text, top = list.TopIndex, downs, moves, ups, arrows, edits, activated,
            shifted, shiftedDowns, shiftHeld = input && GetAsyncKeyState(16) < 0,
            mouseHeld = input && GetAsyncKeyState(1) < 0, arrowHeld = input && GetAsyncKeyState(37) < 0 };
    }

    object Describe()
    {
        return new {
            windowId = Handle.ToInt64().ToString(),
            contentWidth = ClientSize.Width,
            contentHeight = ClientSize.Height,
            dpi = GetDpiForWindow(Handle),
            secondary = !Screen.FromHandle(Handle).Primary
        };
    }

    [STAThread]
    static void Main()
    {
        SetProcessDpiAwarenessContext(new IntPtr(-4)); // Per-monitor v2.
        Console.OutputEncoding = new System.Text.UTF8Encoding(false);
        var a = new WindowPair("A", Screen.PrimaryScreen);
        var b = new WindowPair("B", Screen.AllScreens.FirstOrDefault(s => !s.Primary) ?? Screen.PrimaryScreen);
        var json = new JavaScriptSerializer();
        bool foreground = false;
        Form cover = null;
        string watch = null;
        b.notify = delegate(string name) {
            if (watch != "watch-" + name) return;
            watch = null;
            Console.WriteLine(json.Serialize(new { A = a.State(), B = b.State() }));
        };
        // Let the test abort after the edit landed but before EM_REPLACESEL returns.
        var resume = new AutoResetEvent(false);
        bool watchEdit = false;
        b.edit.TextChanged += delegate {
            if (!watchEdit) return;
            watchEdit = false;
            Console.WriteLine("edited");
            if (!resume.WaitOne(5000)) throw new TimeoutException("No acknowledgement for edit");
        };
        a.BeginInvoke((Action)delegate {
            Console.WriteLine(json.Serialize(new { A = a.Describe(), B = b.Describe() }));
            new Thread(delegate() {
                string command;
                while ((command = Console.ReadLine()) != null && command != "quit" && command != "quit-foreground") {
                    if (command == "resume") { resume.Set(); continue; }
                    a.Invoke((Action)delegate {
                        if (command == "resize") b.Width -= 80;
                        if (command == "watch-edit") watchEdit = true;
                        if (command == "watch-arrow" || command == "watch-down" || command == "watch-text") {
                            watch = command;
                            return;
                        }
                        if (command == "front-A" || command == "front-B") {
                            var form = command == "front-A" ? a : b;
                            if (form == a) {
                                // Windows can deny SetForegroundWindow from a background process.
                                // In the opt-in test only, activate our own verified edit via a physical click.
                                a.TopMost = true;
                                DwmFlush();
                                var point = a.edit.PointToScreen(new Point(20, 8));
                                Cursor.Position = point;
                                if (Cursor.Position != point || WindowFromPoint(point) != a.edit.Handle)
                                    throw new InvalidOperationException("Fixture edit not visible");
                                mouse_event(0x0006, 0, 0, 0, UIntPtr.Zero);
                                a.TopMost = false;
                            } else {
                                SetForegroundWindow(b.Handle);
                            }
                            form.edit.Focus();
                        }
                        if (command == "cover") {
                            var bounds = Screen.PrimaryScreen.Bounds;
                            cover = new Form { FormBorderStyle = FormBorderStyle.None, ShowInTaskbar = false, TopMost = true,
                                StartPosition = FormStartPosition.Manual, Bounds = bounds, BackColor = Color.FromArgb(80, 80, 80) };
                            cover.Show();
                            cover.Update();
                            DwmFlush();
                            if (cover.Bounds != bounds || WindowFromPoint(new Point(bounds.Width / 2, bounds.Height / 2)) != cover.Handle)
                                throw new InvalidOperationException("Primary screen cover not ready");
                        }
                        if (command == "uncover") cover.Dispose();
                        Console.WriteLine(json.Serialize(new { A = a.State(), B = b.State(command == "input-state") }));
                    });
                }
                foreground = command == "quit-foreground";
                a.BeginInvoke((Action)Application.ExitThread);
            }) { IsBackground = true }.Start();
        });
        Application.Run();
        Environment.ExitCode = activated && !foreground ? 1 : 0;
    }
}
