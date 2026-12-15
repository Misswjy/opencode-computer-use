using System;
using System.Runtime.InteropServices;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Threading;

sealed class WpfPair : Window
{
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr window);

    static bool activated;
    int presses;
    readonly TextBox edit = new TextBox();
    readonly Slider slider = new Slider { Minimum = 0, Maximum = 100, Value = 10 };

    WpfPair(string id)
    {
        Title = "OC WPF " + id;
        ShowActivated = false;
        ShowInTaskbar = false;
        Activated += delegate { activated = true; };
        WindowStartupLocation = WindowStartupLocation.Manual;
        Left = SystemParameters.WorkArea.Left + 12;
        Top = SystemParameters.WorkArea.Top + (id == "A" ? 12 : 270);
        Width = 384;
        Height = 210;
        var controls = new StackPanel { Margin = new Thickness(12) };
        var button = new Button { Content = "Action-" + id, Height = 36 };
        button.Click += delegate { presses++; };
        AutomationProperties.SetName(edit, "Edit-" + id);
        AutomationProperties.SetName(slider, "Slider-" + id);
        controls.Children.Add(button);
        controls.Children.Add(edit);
        controls.Children.Add(slider);
        Content = controls;
        Show();
        SetWindowPos(new WindowInteropHelper(this).Handle, new IntPtr(1), 0, 0, 0, 0, 0x13);
    }

    object State()
    {
        return new { presses, text = edit.Text, slider = slider.Value };
    }

    object Describe()
    {
        IntPtr handle = new WindowInteropHelper(this).Handle;
        var content = (FrameworkElement)Content;
        return new {
            windowId = handle.ToInt64().ToString(), dpi = GetDpiForWindow(handle), secondary = false,
            contentWidth = content.ActualWidth, contentHeight = content.ActualHeight
        };
    }

    [STAThread]
    static void Main()
    {
        Console.OutputEncoding = new System.Text.UTF8Encoding(false);
        var app = new Application();
        var a = new WpfPair("A");
        var b = new WpfPair("B");
        var json = new JavaScriptSerializer();
        app.Dispatcher.BeginInvoke(DispatcherPriority.ApplicationIdle, (Action)delegate {
            Console.WriteLine(json.Serialize(new { A = a.Describe(), B = b.Describe() }));
            new Thread(delegate() {
                while (Console.ReadLine() == "state")
                    app.Dispatcher.Invoke((Action)delegate { Console.WriteLine(json.Serialize(new { A = a.State(), B = b.State() })); });
                app.Dispatcher.BeginInvoke((Action)app.Shutdown);
            }) { IsBackground = true }.Start();
        });
        app.Run();
        Environment.ExitCode = activated ? 1 : 0;
    }
}
