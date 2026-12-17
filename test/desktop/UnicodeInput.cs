using System;
using System.Collections.Generic;

// Compile with the production WeChat.cs and Unicode.cs and stand in for Program.cs. No user32 calls.
internal static partial class Program
{
    static readonly StringComparer Equal = StringComparer.OrdinalIgnoreCase;
    static readonly IntPtr Window = new IntPtr(43);
    static readonly List<string> Characters = new List<string>();
    static string executable = "Weixin.exe";
    static int owner = 42, integrity = 8192, loseFocusAfter = -1;
    static bool partial;
    static bool minimized, hidden;
    static int restored, activated;

    static object Identify(int pid, string query, IntPtr window)
    {
        return new { appId = @"win32:exe:C:\" + executable, executable, started = "123", windowFound = !minimized && !hidden, integrity, hostIntegrity = 8192 };
    }

    static uint GetWindowThreadProcessId(IntPtr window, out int pid) { pid = owner; return 1; }
    static IntPtr GetForegroundWindow() { return Characters.Count == loseFocusAfter ? new IntPtr(44) : Window; }
    static bool IsIconic(IntPtr window) { return minimized; }
    static bool ShowWindow(IntPtr window, int command)
    {
        if (window != Window || command != 9) throw new Exception("Unexpected restore");
        restored++;
        minimized = false;
        return true;
    }
    static bool SetForegroundWindow(IntPtr window)
    {
        if (window != Window || minimized) throw new Exception("Unexpected activation");
        activated++;
        return true;
    }

    static uint SendInput(uint count, KeyboardInput[] inputs, int size)
    {
        if (size != 40 || count != inputs.Length || (count != 2 && count != 4)) throw new Exception("Invalid INPUT batch");
        string character = "";
        for (int i = 0; i < inputs.Length; i += 2)
        {
            var down = inputs[i];
            var up = inputs[i + 1];
            if (down.Type != 1 || up.Type != 1 || down.Scan != up.Scan || down.Flags != 4 || up.Flags != 6)
                throw new Exception("Invalid Unicode key pair");
            character += (char)down.Scan;
        }
        Characters.Add(character);
        return partial ? 1 : count;
    }

    static void Main()
    {
        const string appId = @"win32:exe:C:\Weixin.exe";
        loseFocusAfter = 0;
        hidden = true;
        if (((dynamic)ActivateWeChat(42, Window, appId, "123")).code != "window_not_visible") throw new Exception("Hidden window");
        hidden = false;
        minimized = true;
        integrity = 12288;
        if (((dynamic)ActivateWeChat(42, Window, appId, "123")).code != "foreground_unavailable") throw new Exception("Elevated window");
        integrity = 8192;
        if (((dynamic)ActivateWeChat(42, Window, appId, "456")).code != "target_changed") throw new Exception("Changed process");
        if (((dynamic)ActivateWeChat(42, Window, appId + ".old", "123")).code != "target_changed") throw new Exception("Changed app");
        if (restored != 0 || activated != 0) throw new Exception("Unverified activation");
        ActivateWeChat(42, Window, appId, "123");
        loseFocusAfter = -1;
        ActivateWeChat(42, Window, appId, "123");
        if (restored != 1 || activated != 1 || Characters.Count != 0) throw new Exception("Activation must not type");
        foreach (string text in new[] { "", "a\r", "b\n", "a\t", "\u001b", "\u2028", "\u2029", new string('x', 17) })
            if (((dynamic)TypeUnicode(42, Window, text)).code != "invalid_arguments") throw new Exception("Invalid text");
        executable = "WeChatAppEx.exe";
        if (((dynamic)TypeUnicode(42, Window, "X")).code != "target_changed") throw new Exception("Wrong process");
        executable = "WEIXIN.EXE";
        integrity = 12288;
        if (((dynamic)TypeUnicode(42, Window, "X")).code != "foreground_unavailable") throw new Exception("UIPI");
        integrity = 8192;
        owner = 99;
        if (((dynamic)TypeUnicode(42, Window, "X")).posted != 0) throw new Exception("Changed owner");
        owner = 42;
        loseFocusAfter = 2;
        dynamic interrupted = TypeUnicode(42, Window, "你🙂好");
        if (interrupted.code != "target_focus_unconfirmed" || interrupted.posted != 2 ||
            Characters.Count != 2 || Characters[0] != "你" || Characters[1] != "🙂") throw new Exception("Focus loss");
        executable = "WeChat.exe";
        loseFocusAfter = -1;
        partial = true;
        dynamic incomplete = TypeUnicode(42, Window, "ab");
        if (incomplete.posted != 0 || !incomplete.partial || Characters.Count != 3) throw new Exception("Partial SendInput");
        partial = false;
        if (((dynamic)TypeUnicode(42, Window, "好")).posted != 1 || Characters[3] != "好") throw new Exception("Delivery");
    }
}
