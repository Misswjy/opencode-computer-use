using System;
using System.Runtime.InteropServices;
using System.Threading;

internal static partial class Program
{
    const uint InputKeyboard = 1;
    const uint KeyUp = 0x0002;
    const uint KeyUnicode = 0x0004;

    // Win64 INPUT is 40 bytes. The union begins at offset 8, with KEYBDINPUT.wVk left zero.
    [StructLayout(LayoutKind.Explicit, Size = 40)]
    struct KeyboardInput
    {
        [FieldOffset(0)] public uint Type;
        [FieldOffset(10)] public ushort Scan;
        [FieldOffset(12)] public uint Flags;
    }

    static object TypeUnicode(int pid, IntPtr window, string text)
    {
        if (text.Length == 0 || text.Length > 16 || Array.Exists(text.ToCharArray(),
            c => Char.IsControl(c) || c == '\u2028' || c == '\u2029'))
            return new { posted = 0, code = "invalid_arguments", reason = "仅支持 1–16 个 UTF-16 单元的普通文本。" };

        dynamic app = Identify(pid, null, window);
        if (!IsDesktopWeChat(app))
            return new { posted = 0, code = "target_changed", reason = "目标窗口不属于桌面版微信。" };
        if (!app.windowFound)
            return new { posted = 0, code = "window_not_visible", reason = "微信窗口已隐藏或最小化。" };
        if (!CanInteract(app))
            return new { posted = 0, code = "foreground_unavailable", reason = "无法确认允许向该微信窗口输入。" };

        int posted = 0;
        for (int i = 0; i < text.Length; )
        {
            if (posted > 0) Thread.Sleep(150);
            // Send both halves of a surrogate pair in the same SendInput call.
            int units = Char.IsSurrogatePair(text, i) ? 2 : 1;
            var keys = new KeyboardInput[units * 2];
            for (int j = 0; j < units; j++)
            {
                keys[2 * j] = new KeyboardInput { Type = InputKeyboard, Scan = text[i + j], Flags = KeyUnicode };
                keys[2 * j + 1] = new KeyboardInput { Type = InputKeyboard, Scan = text[i + j], Flags = KeyUnicode | KeyUp };
            }
            int owner;
            if (GetWindowThreadProcessId(window, out owner) == 0 || owner != pid || GetForegroundWindow() != window)
                return new { posted, code = "target_focus_unconfirmed", reason = "微信目标窗口失焦，已停止逐字输入。" };
            uint sent = SendInput((uint)keys.Length, keys, Marshal.SizeOf(typeof(KeyboardInput)));
            if (sent != keys.Length)
                return new { posted, partial = sent != 0, code = "helper_failed", reason = "键盘事件未完整投递，已停止输入。" };
            posted++;
            i += units;
        }
        return new { posted };
    }
}
