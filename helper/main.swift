import AppKit
import ApplicationServices
import Foundation

let args = Array(CommandLine.arguments.dropFirst())

func respond(_ value: [String: Any]) -> Never {
    let data = try! JSONSerialization.data(withJSONObject: value)
    FileHandle.standardOutput.write(data)
    exit(0)
}

func installed(_ query: String) -> [[String: String]] {
    let files = FileManager.default
    var urls: [URL] = []
    if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: query) { urls.append(url) }
    let roots = files.urls(for: .applicationDirectory, in: [.localDomainMask, .userDomainMask, .systemDomainMask])
    for root in roots + roots.map({ $0.appendingPathComponent("Utilities") }) {
        urls += (try? files.contentsOfDirectory(at: root, includingPropertiesForKeys: nil, options: .skipsHiddenFiles)) ?? []
    }
    return urls.compactMap { url in
        guard url.pathExtension == "app", let bundle = Bundle(url: url),
              let id = bundle.bundleIdentifier, !id.isEmpty, bundle.executableURL != nil else { return nil }
        let name = (files.displayName(atPath: url.path) as NSString).deletingPathExtension
        let names = [id, name, url.deletingPathExtension().lastPathComponent]
        guard names.contains(where: { $0.caseInsensitiveCompare(query) == .orderedSame }) else { return nil }
        return ["appId": id, "name": name]
    }
}

func identify(_ app: NSRunningApplication, query: String? = nil) -> [String: Any]? {
    guard !app.isTerminated, app.processIdentifier > 0,
          let url = app.bundleURL, let id = app.bundleIdentifier, !id.isEmpty,
          Bundle(url: url)?.bundleIdentifier == id else { return nil }
    let bundleName = url.deletingPathExtension().lastPathComponent
    let name = app.localizedName ?? bundleName
    if let query, ![id, name, bundleName].contains(where: { $0.caseInsensitiveCompare(query) == .orderedSame }) {
        return nil
    }
    // NSRunningApplication.launchDate is nil for apps started outside Launch Services.
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.size)
    guard proc_pidinfo(app.processIdentifier, PROC_PIDTBSDINFO, 0, &info, size) == size else { return nil }
    return [
        "appId": id, "name": name, "pid": app.processIdentifier,
        "started": "\(info.pbi_start_tvsec):\(info.pbi_start_tvusec)",
        "electron": FileManager.default.fileExists(atPath: url.appendingPathComponent("Contents/Frameworks/Electron Framework.framework").path),
    ]
}

// AX titles and rectangles are not unique, even within one application.
@_silgen_name("_AXUIElementGetWindow")
private func axWindowID(_ element: AXUIElement, _ id: UnsafeMutablePointer<CGWindowID>) -> AXError

func isFocused(_ pid: pid_t, _ id: CGWindowID) -> Bool {
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
          AXIsProcessTrusted() else { return false }
    var value: CFTypeRef?
    let app = AXUIElementCreateApplication(pid)
    guard AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &value) == .success,
          let window = value, CFGetTypeID(window) == AXUIElementGetTypeID() else { return false }
    var focused = kCGNullWindowID
    return axWindowID(window as! AXUIElement, &focused) == .success && focused == id
}

// WeChat's custom editor has no AX text token. One Unicode key pair per
// Character works where a single event containing the entire string does not.
func typeUnicode(_ pid: pid_t, _ id: CGWindowID) -> Never {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard let text = String(data: data, encoding: .utf8), !text.isEmpty, text.utf16.count <= 16,
          text.rangeOfCharacter(from: .controlCharacters.union(.newlines)) == nil else {
        respond(["posted": 0, "code": "invalid_arguments", "reason": "仅支持 1–16 个 UTF-16 单元的普通文本。"])
    }
    guard NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.tencent.xinWeChat" else {
        respond(["posted": 0, "code": "target_changed", "reason": "目标进程不是微信。"])
    }
    guard AXIsProcessTrusted(), CGPreflightPostEventAccess() else {
        respond(["posted": 0, "code": "system_permission_missing", "reason": "请检查辅助功能和键盘事件投递权限。"])
    }
    guard let source = CGEventSource(stateID: .privateState) else {
        respond(["posted": 0, "code": "helper_failed", "reason": "无法创建键盘事件源。"])
    }
    var posted = 0
    for character in text {
        if posted > 0 { Thread.sleep(forTimeInterval: 0.15) }
        guard let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) else {
            respond(["posted": posted, "code": "helper_failed", "reason": "无法创建键盘事件。"])
        }
        let units = Array(String(character).utf16)
        for event in [down, up] {
            event.flags = []
            event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
        }
        guard isFocused(pid, id) else {
            respond(["posted": posted, "code": "target_focus_unconfirmed", "reason": "微信目标窗口失焦，已停止逐字输入。"])
        }
        down.post(tap: .cghidEventTap)
        up.post(tap: .cghidEventTap)
        posted += 1
    }
    respond(["posted": posted])
}

// Check just the supplied CGWindowID. Window discovery and capture belong to the embedded Driver.
func verify(_ pid: pid_t, window: String?) -> [String: Any]? {
    guard let app = NSRunningApplication(processIdentifier: pid), var info = identify(app) else { return nil }
    guard let window else { return info }
    guard let id = CGWindowID(window), id != kCGNullWindowID,
          let records = CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [[String: Any]],
          let record = records.first,
          record[kCGWindowNumber as String] as? CGWindowID == id,
          record[kCGWindowOwnerPID as String] as? pid_t == pid else { return nil }
    info["focused"] = isFocused(pid, id)
    if let bounds = record[kCGWindowBounds as String] as? [String: Any],
       let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary), !rect.isEmpty {
        info["windowSize"] = ["width": rect.width, "height": rect.height]
        let center = CGPoint(x: rect.midX, y: rect.midY)
        for screen in NSScreen.screens {
            if let display = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID,
               CGDisplayBounds(display).contains(center) {
                info["dpi"] = 72 * screen.backingScaleFactor
                break
            }
        }
    }
    return info
}

switch args.first {
case "glow":
    runGlow()
case "type-unicode" where args.count == 3:
    guard let pid = pid_t(args[1]), pid > 0, let id = CGWindowID(args[2]), id != kCGNullWindowID else {
        respond(["posted": 0, "code": "invalid_arguments", "reason": "无效的微信窗口。"])
    }
    typeUnicode(pid, id)
case "status":
    respond(["accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess()])
case "installed" where args.count == 2:
    respond(["apps": installed(args[1])])
case "resolve" where args.count == 2:
    if let pid = pid_t(args[1]) {
        respond(["apps": [verify(pid, window: nil)].compactMap { $0 }])
    }
    let apps = NSWorkspace.shared.runningApplications.compactMap { identify($0, query: args[1]) }
    respond(["apps": apps])
case "verify" where args.count == 2 || args.count == 3:
    let pids = args[1].split(separator: ",").compactMap { pid_t($0) }
    let window = args.count == 3 ? args[2] : nil
    respond(["apps": pids.compactMap { verify($0, window: window) }])
default:
    respond(["code": "bad_args", "reason": "Expected status, installed, resolve, verify, type-unicode or glow."])
}
