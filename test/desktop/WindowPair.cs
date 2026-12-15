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

    static bool activated;
    int presses, downs, moves, ups, arrows, edits;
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
        edit.TextChanged += delegate { edits++; };
        edit.KeyDown += delegate(object sender, KeyEventArgs e) { if (e.KeyCode == Keys.Left) arrows++; };
        Controls.Add(edit);
        list.AccessibleName = "List-" + id;
        list.Bounds = new Rectangle(12, 90, 120, 88);
        for (int i = 0; i < 30; i++) list.Items.Add("Item-" + i);
        Controls.Add(list);
        MouseDown += delegate { downs++; };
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

    object State()
    {
        return new { presses, text = edit.Text, top = list.TopIndex, downs, moves, ups, arrows, edits, activated };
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
                while ((command = Console.ReadLine()) != null && command != "quit") {
                    if (command == "resume") { resume.Set(); continue; }
                    a.Invoke((Action)delegate {
                        if (command == "resize") b.Width -= 80;
                        if (command == "watch-edit") watchEdit = true;
                        Console.WriteLine(json.Serialize(new { A = a.State(), B = b.State() }));
                    });
                }
                a.BeginInvoke((Action)Application.ExitThread);
            }) { IsBackground = true }.Start();
        });
        Application.Run();
        Environment.ExitCode = activated ? 1 : 0;
    }
}
