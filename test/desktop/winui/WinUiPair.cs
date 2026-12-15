using System;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Threading;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Markup;
using Microsoft.UI.Xaml.XamlTypeInfo;
using Windows.Graphics;
using WinRT.Interop;

sealed class WinUiPair : Application, IXamlMetadataProvider
{
    static bool activated;
    // Code-only app: use the framework's provider to resolve built-in control resources.
    readonly XamlControlsXamlMetaDataProvider metadata = new XamlControlsXamlMetaDataProvider();
    public IXamlType GetXamlType(Type type) => metadata.GetXamlType(type);
    public IXamlType GetXamlType(string name) => metadata.GetXamlType(name);
    public XmlnsDefinition[] GetXmlnsDefinitions() => metadata.GetXmlnsDefinitions();

    sealed class PairWindow
    {
        [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr window);
        readonly Window window = new Window();
        readonly TextBox edit = new TextBox();
        readonly Slider slider = new Slider { Minimum = 0, Maximum = 100, Value = 10 };
        int presses;

        public PairWindow(string id)
        {
            window.Title = "OC WinUI " + id;
            window.Activated += (_, e) => {
                if (e.WindowActivationState != WindowActivationState.Deactivated) activated = true;
            };
            var button = new Button { Content = "Action-" + id };
            // An edit-targeted combo must not invoke a different UIA element advertising the same shortcut.
            AutomationProperties.SetAcceleratorKey(button, "Ctrl+A");
            button.Click += (_, _) => presses++;
            AutomationProperties.SetName(edit, "Edit-" + id);
            AutomationProperties.SetName(slider, "Slider-" + id);
            window.Content = new StackPanel {
                Margin = new Thickness(12), Spacing = 8, Children = { button, edit, slider }
            };
            var app = window.AppWindow;
            app.IsShownInSwitchers = false;
            app.MoveAndResize(new RectInt32(20, id == "A" ? 20 : 300, 440, 250));
            app.Show(false);
            app.MoveInZOrderAtBottom();
        }

        public object State() => new { presses, text = edit.Text, slider = slider.Value };

        public object Describe()
        {
            var handle = WindowNative.GetWindowHandle(window);
            var size = window.AppWindow.ClientSize;
            return new {
                windowId = handle.ToInt64().ToString(), dpi = GetDpiForWindow(handle), secondary = false,
                contentWidth = size.Width, contentHeight = size.Height
            };
        }
    }

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        UnhandledException += (_, e) => Console.Error.WriteLine(e.Exception);
        Resources.MergedDictionaries.Add(new XamlControlsResources());
        var a = new PairWindow("A");
        var b = new PairWindow("B");
        var queue = DispatcherQueue.GetForCurrentThread();
        queue.TryEnqueue(DispatcherQueuePriority.Low, () => {
            Console.WriteLine(JsonSerializer.Serialize(new { A = a.Describe(), B = b.Describe() }));
            new Thread(() => {
                while (Console.ReadLine() == "state")
                    queue.TryEnqueue(() => Console.WriteLine(JsonSerializer.Serialize(new { A = a.State(), B = b.State() })));
                queue.TryEnqueue(Exit);
            }) { IsBackground = true }.Start();
        });
    }

    [STAThread]
    static int Main()
    {
        WinRT.ComWrappersSupport.InitializeComWrappers();
        Application.Start(_ => {
            SynchronizationContext.SetSynchronizationContext(new DispatcherQueueSynchronizationContext(DispatcherQueue.GetForCurrentThread()));
            new WinUiPair();
        });
        return activated ? 1 : 0;
    }
}
