using System;

internal static partial class Program
{
    static bool IsDesktopWeChat(dynamic app)
    {
        return app != null && app.appId.StartsWith("win32:exe:", StringComparison.Ordinal) &&
            (Equal.Equals(app.executable, "Weixin.exe") || Equal.Equals(app.executable, "WeChat.exe"));
    }

    static bool CanInteract(dynamic app)
    {
        return app.hostIntegrity != null && app.integrity != null && app.integrity <= app.hostIntegrity;
    }

    static object ActivateWeChat(int pid, IntPtr window, string appId, string started)
    {
        dynamic app = Identify(pid, null, window);
        if (!IsDesktopWeChat(app) || app.appId != appId || app.started != started)
            return new { code = "target_changed", reason = "微信进程或窗口已更换，请重新列出窗口。" };
        if (!CanInteract(app))
            return new { code = "foreground_unavailable", reason = "无法核实微信窗口的完整性级别或目标权限较高。" };

        const int Restore = 9; // SW_RESTORE
        if (IsIconic(window)) ShowWindow(window, Restore);
        else if (!app.windowFound)
            return new { code = "window_not_visible", reason = "微信窗口已隐藏，请从托盘手动打开。" };

        // Windows can deny activation. The caller verifies the actual foreground HWND after this request.
        if (GetForegroundWindow() != window) SetForegroundWindow(window);
        return new { };
    }
}
