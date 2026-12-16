import AppKit

// Only count key events delivered to this test editor. Never record other apps' input.
final class Editor: NSTextView {
    var started: TimeInterval?
    var times: [Int] = []
    var digits = ""
    var otherKeys = 0
    var focusLosses = 0
    var origin = NSPoint.zero
    var finished = false

    override func keyDown(with event: NSEvent) {
        guard !finished else { return }
        let chars = event.characters ?? ""
        let digit = chars.utf8.count == 1 && (48...57).contains(chars.utf8.first!)
        let now = ProcessInfo.processInfo.systemUptime
        if started == nil {
            guard digit else { return }
            started = now
            origin = NSEvent.mouseLocation
            emit(["started": true])
        }
        if digit {
            digits += chars
            times.append(Int((now - started!) * 1000))
        } else {
            otherKeys += 1
        }
        super.keyDown(with: event)
    }

    override func resignFirstResponder() -> Bool {
        if started != nil && !finished { focusLosses += 1 }
        return super.resignFirstResponder()
    }
}

func emit(_ value: [String: Any]) {
    let data = try! JSONSerialization.data(withJSONObject: value)
    FileHandle.standardOutput.write(data + Data([10]))
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let targets = Set(CommandLine.arguments.dropFirst().compactMap { CGWindowID($0) })
let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 660, height: 350),
                      styleMask: [.titled, .closable], backing: .buffered, defer: false)
window.title = "OpenCode · 真实并行打字验收"
window.center()
let title = NSTextField(labelWithString: "连续手打  1234567890  ·  重复 30 秒")
title.frame = NSRect(x: 26, y: 284, width: 610, height: 36)
title.font = .boldSystemFont(ofSize: 24)
let status = NSTextField(labelWithString: "点击下方输入框，首个数字开始计时。无需回车，请勿移动鼠标。")
status.frame = NSRect(x: 26, y: 240, width: 610, height: 28)
status.font = .systemFont(ofSize: 16)
let box = NSScrollView(frame: NSRect(x: 26, y: 30, width: 608, height: 196))
box.borderType = .bezelBorder
let editor = Editor(frame: NSRect(origin: .zero, size: box.contentSize))
editor.font = .monospacedSystemFont(ofSize: 22, weight: .regular)
editor.isRichText = false
editor.textContainerInset = NSSize(width: 12, height: 12)
box.documentView = editor
for view in [title, status, box] { window.contentView!.addSubview(view) }
var resigns = 0, inactive = 0, above = 0, samples = 0
var maxDistance = 0.0
for event in [NSWindow.didResignKeyNotification, NSApplication.didResignActiveNotification] {
    NotificationCenter.default.addObserver(forName: event, object: nil, queue: .main) { _ in
        if editor.started != nil && !editor.finished { resigns += 1 }
    }
}
NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: window, queue: .main) { _ in
    app.terminate(nil)
}
let opened = ProcessInfo.processInfo.systemUptime
let timer = Timer.scheduledTimer(withTimeInterval: 0.04, repeats: true) { timer in
    let now = ProcessInfo.processInfo.systemUptime
    guard let start = editor.started else {
        if now - opened > 50 { app.terminate(nil) }
        return
    }
    samples += 1
    if !app.isActive || !window.isKeyWindow || window.firstResponder !== editor ||
        NSWorkspace.shared.frontmostApplication?.processIdentifier != getpid() { inactive += 1 }
    let pos = NSEvent.mouseLocation
    maxDistance = max(maxDistance, hypot(pos.x - editor.origin.x, pos.y - editor.origin.y))
    let list = CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow, .excludeDesktopElements],
        CGWindowID(window.windowNumber)) as? [[String: Any]] ?? []
    if list.contains(where: { targets.contains($0[kCGWindowNumber as String] as? CGWindowID ?? 0) }) { above += 1 }
    let left = 30 - (now - start)
    status.stringValue = "剩余 \(max(0, Int(ceil(left)))) 秒   ·   已输入 \(editor.string.count) 个字符   ·   请继续重复 1234567890"
    guard left <= 0 else { return }
    timer.invalidate()
    editor.finished = true
    title.stringValue = "测试结束，可以停止打字了"
    status.stringValue = "已完成采样，窗口将自动关闭。请返回 OpenCode 查看分析。"
    let digits = editor.digits.compactMap(\.wholeNumberValue)
    let breaks = digits.enumerated().filter { index, digit in
        index == 0 ? digit != 1 : digit != (digits[index-1] + 1) % 10
    }.map { $0.offset + 1 }
    emit(["times": editor.times, "characters": editor.string.count, "otherKeys": editor.otherKeys,
          "matchesKeys": editor.digits == editor.string, "sequenceBreaks": breaks,
          "editorLosses": editor.focusLosses, "resigns": resigns, "inactive": inactive,
          "maxMouseDistance": maxDistance, "above": above, "samples": samples])
    DispatchQueue.main.asyncAfter(deadline: .now() + 3) { app.terminate(nil) }
}
window.makeKeyAndOrderFront(nil)
window.makeFirstResponder(editor)
app.activate(ignoringOtherApps: true)
app.run()
