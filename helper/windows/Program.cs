using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;
using Microsoft.Win32;

internal static partial class Program
{
    const uint QueryLimitedInformation = 0x1000;
    const int NoPackage = 15700;
    const uint TokenQuery = 8;
    const int TokenIntegrityLevel = 25;
    const uint Root = 2;
    const int ExtendedFrameBounds = 9;

    [StructLayout(LayoutKind.Sequential)]
    struct Rect { public int Left, Top, Right, Bottom; }

    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern bool ProcessIdToSessionId(int pid, out int session);
    [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr process, out long start, out long exit, out long kernel, out long user);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder path, ref int size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int GetPackageFamilyName(IntPtr process, ref int size, StringBuilder family);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int GetApplicationUserModelId(IntPtr process, ref int size, StringBuilder id);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int SHParseDisplayName(string name, IntPtr context, out IntPtr item, uint flags, IntPtr attributes);
    [DllImport("shell32.dll", ExactSpelling = true)]
    static extern int SHGetNameFromIDList(IntPtr item, uint flags, out IntPtr name);
    [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll")] static extern bool GetTokenInformation(IntPtr token, int info, IntPtr data, int size, out int needed);
    [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
    [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthority(IntPtr sid, int index);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, [In] KeyboardInput[] inputs, int size);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(System.Drawing.Point point);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int size);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out Rect rect, int size);

    static readonly int Session = Process.GetCurrentProcess().SessionId;
    static readonly StringComparer Equal = StringComparer.OrdinalIgnoreCase;

    static bool Visible(IntPtr window)
    {
        int cloaked;
        return IsWindowVisible(window) && !IsIconic(window)
            && DwmGetWindowAttribute(window, 14, out cloaked, sizeof(int)) == 0 && cloaked == 0;
    }

    static int? Integrity(IntPtr process)
    {
        IntPtr token;
        if (!OpenProcessToken(process, TokenQuery, out token)) return null;
        int size;
        GetTokenInformation(token, TokenIntegrityLevel, IntPtr.Zero, 0, out size);
        IntPtr data = Marshal.AllocHGlobal(size);
        try
        {
            if (!GetTokenInformation(token, TokenIntegrityLevel, data, size, out size)) return null;
            IntPtr sid = Marshal.ReadIntPtr(data);
            int last = Marshal.ReadByte(GetSidSubAuthorityCount(sid)) - 1;
            return Marshal.ReadInt32(GetSidSubAuthority(sid, last));
        }
        finally
        {
            Marshal.FreeHGlobal(data);
            CloseHandle(token);
        }
    }

    // Resolve the localised AppsFolder name for this exact AUMID, not a package-wide alias.
    static string DisplayName(string id)
    {
        IntPtr item, name;
        if (SHParseDisplayName(@"shell:AppsFolder\" + id, IntPtr.Zero, out item, 0, IntPtr.Zero) != 0) return null;
        int result = SHGetNameFromIDList(item, 0, out name);
        Marshal.FreeCoTaskMem(item);
        if (result != 0) return null;
        string value = Marshal.PtrToStringUni(name);
        Marshal.FreeCoTaskMem(name);
        return value;
    }

    // App Paths stores executable registrations. Never parse a shortcut command line.
    static void AppPaths(RegistryKey hive, string query, List<object> apps)
    {
        using (var paths = hive.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths"))
        {
            if (paths == null) return;
            foreach (string key in paths.GetSubKeyNames())
            using (var entry = paths.OpenSubKey(key))
            {
                string path = entry == null ? null : entry.GetValue(null) as string;
                if (String.IsNullOrEmpty(path)) continue;
                path = path.Trim().Trim('"');
                if (path.Length < 4 || path[1] != ':' || path[2] != '\\' ||
                    !path.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) || !File.Exists(path)) continue;
                path = Path.GetFullPath(path);
                // Windows 11 also registers packaged apps (e.g. Notepad) in App Paths.
                // They must be resolved through the specific AppsFolder AUMID below.
                if (path.IndexOf(@"\WindowsApps\", StringComparison.OrdinalIgnoreCase) >= 0) continue;
                string appId = "win32:exe:" + path;
                string name = Path.GetFileNameWithoutExtension(path);
                if (Equal.Equals(query, appId) || Equal.Equals(query, name) || Equal.Equals(query, Path.GetFileName(path)))
                    apps.Add(new { appId, name });
            }
        }
    }

    static void Installed(string query, List<object> apps)
    {
        AppPaths(Registry.CurrentUser, query, apps);
        AppPaths(Registry.LocalMachine, query, apps);
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("Shell.Application"));
        foreach (dynamic item in shell.NameSpace("shell:AppsFolder").Items())
        {
            string id = item.Path;
            if (String.IsNullOrEmpty(id) || !id.Contains("!") || id.Contains("\\")) continue;
            string appId = "win32:aumid:" + id;
            string name = item.Name;
            if (Equal.Equals(query, appId) || Equal.Equals(query, name)) apps.Add(new { appId, name });
        }
    }

    static object Identify(int pid, string query, IntPtr window, int? pixelX = null, int? pixelY = null)
    {
        int session;
        if (!ProcessIdToSessionId(pid, out session) || session != Session) return null;
        IntPtr process = OpenProcess(QueryLimitedInformation, false, pid);
        if (process == IntPtr.Zero) return null;
        try
        {
            long started, exit, kernel, user;
            if (!GetProcessTimes(process, out started, out exit, out kernel, out user) || exit != 0) return null;
            var path = new StringBuilder(32768);
            int size = path.Capacity;
            if (!QueryFullProcessImageName(process, 0, path, ref size)) return null;
            string image = Path.GetFullPath(path.ToString());
            string executable = Path.GetFileName(image);
            string stem = Path.GetFileNameWithoutExtension(image);
            string name = stem;
            string appId;
            var id = new StringBuilder(256);
            size = id.Capacity;
            int status = GetPackageFamilyName(process, ref size, id);
            if (status == NoPackage)
            {
                appId = "win32:exe:" + image;
            }
            else
            {
                size = id.Capacity;
                if (status != 0 || GetApplicationUserModelId(process, ref size, id) != 0 || id.Length == 0) return null;
                appId = "win32:aumid:" + id;
                name = DisplayName(id.ToString()) ?? stem;
            }
            if (query != null && !Equal.Equals(query, appId) && !Equal.Equals(query, name)
                && !Equal.Equals(query, stem) && !Equal.Equals(query, executable)) return null;

            uint? dpi = null;
            string windowClass = null;
            object windowSize = null;
            object windowBounds = null;
            bool focused = false;
            if (window != IntPtr.Zero)
            {
                int owner;
                if (GetWindowThreadProcessId(window, out owner) == 0 || owner != pid || GetAncestor(window, Root) != window)
                    return null;
                var className = new StringBuilder(256);
                if (GetClassName(window, className, className.Capacity) == 0) return null;
                windowClass = className.ToString();
                dpi = GetDpiForWindow(window);
                if (dpi == 0) return null;
                // Match Cua's window_bounds in physical pixels, not a DPI-virtualized client rectangle.
                Rect rect;
                if (DwmGetWindowAttribute(window, ExtendedFrameBounds, out rect, Marshal.SizeOf(typeof(Rect))) == 0
                    && rect.Right > rect.Left && rect.Bottom > rect.Top)
                {
                    windowSize = new { width = rect.Right - rect.Left, height = rect.Bottom - rect.Top };
                    windowBounds = new { x = rect.Left, y = rect.Top, width = rect.Right - rect.Left, height = rect.Bottom - rect.Top };
                    focused = GetForegroundWindow() == window;
                    if (focused && pixelX.HasValue && pixelY.HasValue)
                    {
                        // 0.76.2 maps window bitmap pixels from a one-pixel inset of the DWM frame.
                        var point = new System.Drawing.Point(rect.Left + 1 + pixelX.Value, rect.Top + 1 + pixelY.Value);
                        focused = GetAncestor(WindowFromPoint(point), Root) == window;
                    }
                }
            }
            int? hostIntegrity = window == IntPtr.Zero ? null : Integrity(Process.GetCurrentProcess().Handle);
            return new { appId, pid, name, executable, started = started.ToString(), integrity = Integrity(process), hostIntegrity,
                dpi, windowSize, windowBounds, windowClass, focused,
                windowFound = window == IntPtr.Zero || Visible(window) };
        }
        finally { CloseHandle(process); }
    }

    static object Run(string[] args)
    {
        bool interactive = Environment.UserInteractive && Session != 0;
        if (args.Length == 1 && args[0] == "status")
            return new { interactive, session = Session, integrity = Integrity(Process.GetCurrentProcess().Handle) };
        if (!interactive) return new { code = "system_permission_missing", reason = "OpenCode requires an interactive desktop session." };

        var apps = new List<object>();
        int pid;
        if ((args.Length == 3 && args[0] == "type-unicode") || (args.Length == 5 && args[0] == "activate"))
        {
            ulong hwnd;
            if (!int.TryParse(args[1], out pid) || pid <= 0 || !ulong.TryParse(args[2], out hwnd) || hwnd == 0)
                return new { posted = 0, code = "invalid_arguments", reason = "无效的微信窗口。" };
            var window = new IntPtr(unchecked((long)hwnd));
            if (args[0] == "activate") return ActivateWeChat(pid, window, args[3], args[4]);
            using (var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false, true), false))
                return TypeUnicode(pid, window, input.ReadToEnd());
        }
        if (args.Length == 2 && args[0] == "installed")
        {
            Installed(args[1], apps);
        }
        else if (args.Length == 2 && args[0] == "resolve")
        {
            if (int.TryParse(args[1], out pid)) apps.Add(Identify(pid, null, IntPtr.Zero));
            else
            {
                foreach (Process process in Process.GetProcesses())
                    using (process) apps.Add(Identify(process.Id, args[1], IntPtr.Zero));
            }
        }
        else if ((args.Length == 2 || args.Length == 3 || args.Length == 5) && args[0] == "verify")
        {
            ulong hwnd = 0;
            if (args.Length >= 3 && (!ulong.TryParse(args[2], out hwnd) || hwnd == 0))
                return new { code = "target_changed", reason = "Invalid HWND." };
            int x = 0, y = 0;
            bool pixel = args.Length == 5;
            if (pixel && (!int.TryParse(args[3], out x) || !int.TryParse(args[4], out y) || x < 0 || y < 0))
                return new { code = "bad_args", reason = "Invalid window pixel." };
            foreach (string value in args[1].Split(','))
                if (int.TryParse(value, out pid)) apps.Add(Identify(pid, null, new IntPtr(unchecked((long)hwnd)),
                    pixel ? (int?)x : null, pixel ? (int?)y : null));
        }
        else return new { code = "bad_args", reason = "Expected status, installed, resolve, verify, activate or type-unicode." };
        apps.RemoveAll(app => app == null);
        return new { apps };
    }

    [STAThread]
    static void Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        SetProcessDpiAwarenessContext(new IntPtr(-4)); // Per-monitor v2, including the DWM frame crop.
        if (Environment.UserInteractive && Session != 0 && args.Length > 0)
        {
            if (args.Length == 1 && args[0] == "glow") { Glow.Run(); return; }
            if (args[0] == "stream-window" || args[0] == "stream-display") { StreamVideo(args); return; }
        }
        Console.WriteLine(new JavaScriptSerializer().Serialize(Run(args)));
    }
}
