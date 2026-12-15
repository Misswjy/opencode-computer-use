using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

internal static class Program
{
    const uint QueryLimitedInformation = 0x1000;
    const int NoPackage = 15700;
    const uint TokenQuery = 8;
    const int TokenIntegrityLevel = 25;
    const uint Root = 2;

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
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr window);

    static readonly int Session = Process.GetCurrentProcess().SessionId;
    static readonly StringComparer Equal = StringComparer.OrdinalIgnoreCase;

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

    static object Identify(int pid, string query, IntPtr window)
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
            if (window != IntPtr.Zero)
            {
                int owner;
                if (GetWindowThreadProcessId(window, out owner) == 0 || owner != pid || GetAncestor(window, Root) != window)
                    return null;
                dpi = GetDpiForWindow(window);
                if (dpi == 0) return null;
            }
            return new { appId, pid, name, executable, started = started.ToString(), integrity = Integrity(process), dpi };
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
        if (args.Length == 2 && args[0] == "resolve")
        {
            if (int.TryParse(args[1], out pid)) apps.Add(Identify(pid, null, IntPtr.Zero));
            else
            {
                foreach (Process process in Process.GetProcesses())
                    using (process) apps.Add(Identify(process.Id, args[1], IntPtr.Zero));
            }
        }
        else if ((args.Length == 2 || args.Length == 3) && args[0] == "verify")
        {
            ulong hwnd = 0;
            if (args.Length == 3 && (!ulong.TryParse(args[2], out hwnd) || hwnd == 0))
                return new { code = "target_changed", reason = "Invalid HWND." };
            foreach (string value in args[1].Split(','))
                if (int.TryParse(value, out pid)) apps.Add(Identify(pid, null, new IntPtr(unchecked((long)hwnd))));
        }
        else return new { code = "bad_args", reason = "Expected status, resolve or verify." };
        apps.RemoveAll(app => app == null);
        return new { apps };
    }

    [STAThread]
    static void Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        Console.WriteLine(new JavaScriptSerializer().Serialize(Run(args)));
    }
}
