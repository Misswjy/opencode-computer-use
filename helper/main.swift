import Foundation
import CoreGraphics
import ApplicationServices
import ImageIO
import UniformTypeIdentifiers
import AppKit
import QuartzCore

// MARK: - Output helpers

let stdout = FileHandle.standardOutput

func printJSON(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
       let nl = "\n".data(using: .utf8) {
        stdout.write(data)
        stdout.write(nl)
    }
}

func fail(_ message: String, code: String = "error") -> Never {
    printJSON(["ok": false, "error": message, "code": code])
    exit(1)
}

func succeed(_ extra: [String: Any] = [:]) -> Never {
    var obj: [String: Any] = ["ok": true]
    for (k, v) in extra { obj[k] = v }
    printJSON(obj)
    exit(0)
}

// MARK: - Cancellation & held input cleanup

var cancelRequested: sig_atomic_t = 0
var heldModifierKeys: [(keyCode: CGKeyCode, flag: CGEventFlags)] = []
var heldMouseButton: CGMouseButton?
var heldMouseUpType: CGEventType?

func installCancelHandlers() {
    signal(SIGTERM) { _ in cancelRequested = 1 }
    signal(SIGINT) { _ in cancelRequested = 1 }
    signal(SIGHUP) { _ in cancelRequested = 1 }
}

func releaseHeldInputs() {
    let source = CGEventSource(stateID: .hidSystemState)!
    let loc = CGEvent(source: nil)?.location ?? .zero
    if let button = heldMouseButton, let upType = heldMouseUpType {
        if let up = CGEvent(mouseEventSource: source, mouseType: upType, mouseCursorPosition: loc, mouseButton: button) {
            up.flags = []
            up.post(tap: .cghidEventTap)
        }
        heldMouseButton = nil
        heldMouseUpType = nil
        usleep(12_000)
    }
    var remainingFlags: CGEventFlags = []
    for (_, flag) in heldModifierKeys { remainingFlags.insert(flag) }
    for (keyCode, flag) in heldModifierKeys.reversed() {
        remainingFlags.remove(flag)
        if let up = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false) {
            up.flags = remainingFlags
            up.post(tap: .cghidEventTap)
        }
        usleep(12_000)
    }
    heldModifierKeys.removeAll()
}

func checkCancelled() {
    if cancelRequested != 0 {
        releaseHeldInputs()
        fail("desktop action cancelled", code: "cancelled")
    }
}

func interruptibleSleep(_ micros: UInt32) {
    var remaining = micros
    while remaining > 0 {
        checkCancelled()
        let chunk = min(remaining, 10_000)
        usleep(chunk)
        remaining -= chunk
    }
}

// MARK: - Arg parsing

let rawArgs = Array(CommandLine.arguments.dropFirst())

func opt(_ name: String) -> String? {
    guard let i = rawArgs.firstIndex(of: name), i + 1 < rawArgs.count else { return nil }
    return rawArgs[i + 1]
}

func flag(_ name: String) -> Bool {
    rawArgs.contains(name)
}

func requireOpt(_ name: String) -> String {
    guard let v = opt(name) else { fail("missing required option \(name)", code: "bad_args") }
    return v
}

guard let command = rawArgs.first else {
    fail("usage: cua-helper <status|app-info|release-all|request-permissions|screens|screenshot|ax-tree|click|drag|type|key|scroll|overlay> [options]", code: "bad_args")
}

// MARK: - Displays

struct DisplayInfo {
    let index: Int
    let id: CGDirectDisplayID
    let x: Double
    let y: Double
    let width: Double
    let height: Double
    let pixelWidth: Int
    let pixelHeight: Int
    let scale: Double
    let isMain: Bool

    var json: [String: Any] {
        [
            "index": index,
            "id": id,
            "x": x, "y": y,
            "width": width, "height": height,
            "pixelWidth": pixelWidth, "pixelHeight": pixelHeight,
            "scale": scale,
            "main": isMain,
        ]
    }
}

func activeDisplays() -> [DisplayInfo] {
    var count: UInt32 = 0
    CGGetActiveDisplayList(0, nil, &count)
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    CGGetActiveDisplayList(count, &ids, &count)
    let mainID = CGMainDisplayID()
    var out: [DisplayInfo] = []
    for (i, id) in ids.enumerated() {
        let b = CGDisplayBounds(id)
        var pw = 0
        var ph = 0
        if let mode = CGDisplayCopyDisplayMode(id) {
            pw = mode.pixelWidth
            ph = mode.pixelHeight
        }
        if pw == 0 || ph == 0 {
            pw = Int(b.width)
            ph = Int(b.height)
        }
        let scale = b.width > 0 ? Double(pw) / Double(b.width) : 1.0
        out.append(DisplayInfo(
            index: i, id: id,
            x: Double(b.origin.x), y: Double(b.origin.y),
            width: Double(b.width), height: Double(b.height),
            pixelWidth: pw, pixelHeight: ph,
            scale: scale,
            isMain: id == mainID
        ))
    }
    return out
}

func resolvePoint(x rawX: Double, y rawY: Double, displayIndex: Int?) -> CGPoint {
    if let di = displayIndex {
        let displays = activeDisplays()
        guard di >= 0 && di < displays.count else {
            fail("display index \(di) out of range (0..\(max(displays.count - 1, 0)))", code: "bad_args")
        }
        let d = displays[di]
        return CGPoint(x: d.x + rawX, y: d.y + rawY)
    }
    return CGPoint(x: rawX, y: rawY)
}

// MARK: - Application targeting

func findRunningApplication(_ appQuery: String?) -> NSRunningApplication? {
    let workspace = NSWorkspace.shared
    guard let appQuery = appQuery else { return workspace.frontmostApplication }
    let q = appQuery.lowercased()
    let running = workspace.runningApplications.filter { $0.activationPolicy == .regular || $0.localizedName != nil }
    return running.first { app in
        if let pid = Int32(appQuery), app.processIdentifier == pid { return true }
        let names = [
            app.localizedName ?? "",
            app.bundleIdentifier ?? "",
            app.executableURL?.lastPathComponent ?? "",
            app.bundleURL?.deletingPathExtension().lastPathComponent ?? "",
        ].map { $0.lowercased() }
        return names.contains { $0 == q || $0.contains(q) }
    }
}

func verifyFrontmostBundle(_ expected: String?) {
    guard let expected = expected, !expected.isEmpty else { return }
    guard let front = NSWorkspace.shared.frontmostApplication else {
        fail("no frontmost application to verify against \(expected)", code: "bundle_mismatch")
    }
    let actual = front.bundleIdentifier ?? ""
    if actual != expected {
        let got = actual.isEmpty ? (front.localizedName ?? "unknown") : actual
        fail("frontmost application changed: expected \(expected), got \(got). Bring the authorized app back to the foreground and retry.", code: "bundle_mismatch")
    }
}

func printAppInfo() -> Never {
    let query = opt("--app")
    guard let app = findRunningApplication(query) else {
        if let query = query {
            fail("no running application matches \(query)", code: "app_not_found")
        }
        fail("no frontmost application", code: "app_not_found")
    }
    succeed([
        "name": app.localizedName ?? "",
        "bundleId": app.bundleIdentifier ?? "",
        "pid": Int(app.processIdentifier),
    ])
}

// MARK: - Permissions

func requireAccessibility() {
    if !AXIsProcessTrusted() {
        fail("Accessibility permission not granted. Grant it in System Settings > Privacy & Security > Accessibility for the app running OpenCode, then retry.", code: "accessibility_denied")
    }
}

// MARK: - Screenshot

func resizeImage(_ image: CGImage, width: Int, height: Int) -> CGImage? {
    guard let ctx = CGContext(
        data: nil,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { return nil }
    ctx.interpolationQuality = .high
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    return ctx.makeImage()
}

func captureScreenshot() -> Never {
    let displayIndex = Int(opt("--display") ?? "0") ?? 0
    let outPath = requireOpt("--out")
    let initialQuality = max(0.15, min(0.95, Double(opt("--quality") ?? "0.45") ?? 0.45))
    let maxDim = max(320, min(4096, Int(opt("--max-dim") ?? "1280") ?? 1280))
    let maxBytes = max(10 * 1024, min(1024 * 1024, Int(opt("--max-bytes") ?? String(80 * 1024)) ?? 80 * 1024))
    let displays = activeDisplays()
    guard displayIndex >= 0 && displayIndex < displays.count else {
        fail("display index \(displayIndex) out of range", code: "bad_args")
    }
    verifyFrontmostBundle(opt("--expect-bundle"))
    let disp = displays[displayIndex]

    let tmpPath = NSTemporaryDirectory() + "cua-helper-\(UUID().uuidString).png"
    defer { try? FileManager.default.removeItem(atPath: tmpPath) }

    // Display numbering for screencapture is 1-based; -D selects the display.
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    proc.arguments = ["-x", "-D", String(displayIndex + 1), tmpPath]
    let errPipe = Pipe()
    proc.standardError = errPipe
    proc.standardOutput = Pipe()
    do {
        try proc.run()
    } catch {
        fail("failed to launch screencapture: \(error.localizedDescription)", code: "screenshot_failed")
    }
    proc.waitUntilExit()
    let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
    let errText = String(data: errData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if proc.terminationStatus != 0 || !FileManager.default.fileExists(atPath: tmpPath) {
        if errText.localizedCaseInsensitiveContains("could not create image") || errText.isEmpty {
            fail("Screen Recording permission not granted (screencapture: \(errText)). Grant Screen Recording to the app running OpenCode in System Settings > Privacy & Security > Screen & System Audio Recording, then retry.", code: "screen_recording_denied")
        }
        fail("screencapture failed: \(errText)", code: "screenshot_failed")
    }

    guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: tmpPath) as CFURL, nil),
          let full = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        fail("failed to read captured screenshot", code: "screenshot_failed")
    }

    // Scale to logical point size first, then cap the longest side to keep image parts small.
    let logicalW = Int(disp.width.rounded())
    let logicalH = Int(disp.height.rounded())
    let factor = min(1.0, Double(maxDim) / Double(max(logicalW, logicalH)))
    let targetW = max(1, Int((Double(logicalW) * factor).rounded()))
    let targetH = max(1, Int((Double(logicalH) * factor).rounded()))
    let image: CGImage
    if full.width == targetW && full.height == targetH {
        image = full
    } else if let resized = resizeImage(full, width: targetW, height: targetH) {
        image = resized
    } else {
        fail("failed to resize screenshot", code: "screenshot_failed")
    }
    let finalW = image.width
    let finalH = image.height
    let scaleX = disp.width / Double(finalW)
    let scaleY = disp.height / Double(finalH)

    // Write JPEG and lower quality if needed to keep a single screenshot within maxBytes.
    let outURL = URL(fileURLWithPath: outPath)
    var encoderQuality = initialQuality
    var writtenBytes = 0
    for attempt in 0..<5 {
        try? FileManager.default.removeItem(at: outURL)
        guard let dest = CGImageDestinationCreateWithURL(outURL as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else {
            fail("failed to create output file at \(outPath)", code: "screenshot_failed")
        }
        CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: encoderQuality] as CFDictionary)
        guard CGImageDestinationFinalize(dest) else {
            fail("failed to write JPEG to \(outPath)", code: "screenshot_failed")
        }
        let attrs = try? FileManager.default.attributesOfItem(atPath: outPath)
        writtenBytes = (attrs?[.size] as? NSNumber)?.intValue ?? 0
        if writtenBytes <= maxBytes || encoderQuality <= 0.25 || attempt == 4 { break }
        encoderQuality = max(0.25, encoderQuality - 0.1)
    }

    succeed([
        "path": outPath,
        "width": finalW,
        "height": finalH,
        "logicalWidth": disp.width,
        "logicalHeight": disp.height,
        "scale": scaleX,
        "scaleX": scaleX,
        "scaleY": scaleY,
        "quality": (encoderQuality * 100).rounded() / 100,
        "bytes": writtenBytes,
        "display": disp.json,
        "displays": displays.map { $0.json },
    ])
}

// MARK: - Mouse

func moveMouse(to point: CGPoint, source: CGEventSource) {
    if let e = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) {
        e.post(tap: .cghidEventTap)
    }
    interruptibleSleep(15_000)
}

let modifierKeyCodesMap: [String: CGKeyCode] = [
    "cmd": 55, "command": 55, "meta": 55, "super": 55,
    "shift": 56, "alt": 58, "opt": 58, "option": 58,
    "ctrl": 59, "control": 59, "fn": 63,
]

typealias ParsedModifiers = (tokens: [String], flags: CGEventFlags, keys: [(CGKeyCode, CGEventFlags)])

func parseModifiers(_ raw: String?) -> ParsedModifiers {
    let tokens = (raw ?? "").split(separator: ",")
        .map { $0.trimmingCharacters(in: .whitespaces).lowercased() }
        .filter { !$0.isEmpty }
    var flags: CGEventFlags = []
    var keys: [(CGKeyCode, CGEventFlags)] = []
    for token in tokens {
        guard let flag = modifierFlag(token), let keyCode = modifierKeyCodesMap[token] else {
            fail("unknown modifier \(token)", code: "bad_args")
        }
        flags.insert(flag)
        keys.append((keyCode, flag))
    }
    return (tokens, flags, keys)
}

func pressModifierKeys(_ mods: ParsedModifiers, source: CGEventSource) {
    var currentFlags: CGEventFlags = []
    for (keyCode, flag) in mods.keys {
        checkCancelled()
        currentFlags.insert(flag)
        heldModifierKeys.append((keyCode, flag))
        if let down = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true) {
            down.flags = currentFlags
            down.post(tap: .cghidEventTap)
        }
        interruptibleSleep(12_000)
    }
}

func clickMouse() -> Never {
    requireAccessibility()
    checkCancelled()
    let x = Double(requireOpt("--x")) ?? 0
    let y = Double(requireOpt("--y")) ?? 0
    let displayIndex = opt("--display").flatMap { Int($0) }
    let buttonName = (opt("--button") ?? "left").lowercased()
    let count = max(1, Int(opt("--count") ?? "1") ?? 1)
    let point = resolvePoint(x: x, y: y, displayIndex: displayIndex)
    let mods = parseModifiers(opt("--mods"))
    let downType: CGEventType
    let upType: CGEventType
    let button: CGMouseButton
    switch buttonName {
    case "left":
        downType = .leftMouseDown; upType = .leftMouseUp; button = .left
    case "right":
        downType = .rightMouseDown; upType = .rightMouseUp; button = .right
    case "middle", "center":
        downType = .otherMouseDown; upType = .otherMouseUp; button = .center
    default:
        fail("unknown button \(buttonName)", code: "bad_args")
    }

    verifyFrontmostBundle(opt("--expect-bundle"))
    let source = CGEventSource(stateID: .hidSystemState)!
    moveMouse(to: point, source: source)
    verifyFrontmostBundle(opt("--expect-bundle"))
    pressModifierKeys(mods, source: source)

    for i in 1...count {
        checkCancelled()
        let clickState = Int64(i)
        if let down = CGEvent(mouseEventSource: source, mouseType: downType, mouseCursorPosition: point, mouseButton: button) {
            down.setIntegerValueField(.mouseEventClickState, value: clickState)
            down.flags = mods.flags
            heldMouseButton = button
            heldMouseUpType = upType
            down.post(tap: .cghidEventTap)
        }
        interruptibleSleep(25_000)
        if let up = CGEvent(mouseEventSource: source, mouseType: upType, mouseCursorPosition: point, mouseButton: button) {
            up.setIntegerValueField(.mouseEventClickState, value: clickState)
            up.flags = mods.flags
            up.post(tap: .cghidEventTap)
        }
        heldMouseButton = nil
        heldMouseUpType = nil
        if i < count { interruptibleSleep(40_000) }
    }
    interruptibleSleep(20_000)
    releaseHeldInputs()
    checkCancelled()
    succeed(["x": point.x, "y": point.y, "button": buttonName, "count": count, "mods": mods.tokens])
}

// MARK: - Drag

func dragMouse() -> Never {
    requireAccessibility()
    checkCancelled()
    let fromX = Double(requireOpt("--from-x")) ?? 0
    let fromY = Double(requireOpt("--from-y")) ?? 0
    let toX = Double(requireOpt("--to-x")) ?? 0
    let toY = Double(requireOpt("--to-y")) ?? 0
    let displayIndex = opt("--display").flatMap { Int($0) }
    let durationMs = max(50, min(15_000, Int(opt("--duration") ?? "500") ?? 500))
    let buttonName = (opt("--button") ?? "left").lowercased()
    let start = resolvePoint(x: fromX, y: fromY, displayIndex: displayIndex)
    let end = resolvePoint(x: toX, y: toY, displayIndex: displayIndex)

    let mods = parseModifiers(opt("--mods"))
    let source = CGEventSource(stateID: .hidSystemState)!
    let downType: CGEventType
    let dragType: CGEventType
    let upType: CGEventType
    let button: CGMouseButton
    switch buttonName {
    case "left":
        downType = .leftMouseDown; dragType = .leftMouseDragged; upType = .leftMouseUp; button = .left
    case "right":
        downType = .rightMouseDown; dragType = .rightMouseDragged; upType = .rightMouseUp; button = .right
    case "middle", "center":
        downType = .otherMouseDown; dragType = .otherMouseDragged; upType = .otherMouseUp; button = .center
    default:
        fail("unknown button \(buttonName)", code: "bad_args")
    }

    verifyFrontmostBundle(opt("--expect-bundle"))
    moveMouse(to: start, source: source)
    verifyFrontmostBundle(opt("--expect-bundle"))
    // Press modifier keys first so the system and target app see them held during the drag.
    pressModifierKeys(mods, source: source)
    if let down = CGEvent(mouseEventSource: source, mouseType: downType, mouseCursorPosition: start, mouseButton: button) {
        down.setIntegerValueField(.mouseEventClickState, value: 1)
        down.flags = mods.flags
        heldMouseButton = button
        heldMouseUpType = upType
        down.post(tap: .cghidEventTap)
    }
    interruptibleSleep(35_000)

    let steps = max(8, min(120, durationMs / 12))
    let stepMicros = UInt32((durationMs * 1000) / steps)
    for i in 1...steps {
        checkCancelled()
        let t = Double(i) / Double(steps)
        let point = CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t)
        if let move = CGEvent(mouseEventSource: source, mouseType: dragType, mouseCursorPosition: point, mouseButton: button) {
            move.setIntegerValueField(.mouseEventClickState, value: 1)
            move.flags = mods.flags
            move.post(tap: .cghidEventTap)
        }
        interruptibleSleep(stepMicros)
    }
    interruptibleSleep(25_000)
    if let up = CGEvent(mouseEventSource: source, mouseType: upType, mouseCursorPosition: end, mouseButton: button) {
        up.setIntegerValueField(.mouseEventClickState, value: 1)
        up.flags = mods.flags
        up.post(tap: .cghidEventTap)
    }
    heldMouseButton = nil
    heldMouseUpType = nil
    interruptibleSleep(20_000)
    releaseHeldInputs()
    checkCancelled()
    succeed([
        "from": ["x": start.x, "y": start.y],
        "to": ["x": end.x, "y": end.y],
        "durationMs": durationMs,
        "button": buttonName,
        "mods": mods.tokens,
    ])
}

// MARK: - Accessibility tree

func axValue(_ el: AXUIElement, _ attr: CFString) -> CFTypeRef? {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(el, attr, &value)
    return err == .success ? value : nil
}

func axString(_ el: AXUIElement, _ attr: CFString) -> String? {
    guard let value = axValue(el, attr) else { return nil }
    if let s = value as? String { return s }
    if let n = value as? NSNumber { return n.stringValue }
    return nil
}

func axBool(_ el: AXUIElement, _ attr: CFString) -> Bool? {
    guard let value = axValue(el, attr) else { return nil }
    if let n = value as? NSNumber { return n.boolValue }
    return nil
}

func axElement(_ el: AXUIElement, _ attr: CFString) -> AXUIElement? {
    guard let value = axValue(el, attr) else { return nil }
    if CFGetTypeID(value) == AXUIElementGetTypeID() {
        return unsafeBitCast(value, to: AXUIElement.self)
    }
    return nil
}

func axChildren(_ el: AXUIElement) -> [AXUIElement] {
    guard let value = axValue(el, kAXChildrenAttribute as CFString) else { return [] }
    if let arr = value as? [AXUIElement] { return arr }
    return []
}

func axPoint(_ el: AXUIElement, _ attr: CFString) -> CGPoint? {
    guard let value = axValue(el, attr) else { return nil }
    guard CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
    let axv = unsafeBitCast(value, to: AXValue.self)
    var p = CGPoint.zero
    if AXValueGetValue(axv, .cgPoint, &p) { return p }
    return nil
}

func axSize(_ el: AXUIElement) -> CGSize? {
    guard let value = axValue(el, kAXSizeAttribute as CFString) else { return nil }
    guard CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
    let axv = unsafeBitCast(value, to: AXValue.self)
    var s = CGSize.zero
    if AXValueGetValue(axv, .cgSize, &s) { return s }
    return nil
}

func cleanText(_ raw: String?, limit: Int = 80) -> String? {
    guard let raw = raw else { return nil }
    let collapsed = raw.replacingOccurrences(of: "\n", with: " ")
        .replacingOccurrences(of: "\t", with: " ")
        .split(separator: " ", omittingEmptySubsequences: true)
        .joined(separator: " ")
    if collapsed.isEmpty { return nil }
    if collapsed.count <= limit { return collapsed }
    return String(collapsed.prefix(limit)) + "…"
}

let actionableRoles: Set<String> = [
    "AXButton", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXComboBox",
    "AXTextField", "AXTextArea", "AXSearchField", "AXMenuItem", "AXMenuButton",
    "AXLink", "AXTab", "AXRow", "AXSlider", "AXIncrementor", "AXDisclosureTriangle",
    "AXColorWell", "AXToggle", "AXOutline", "AXColumn", "AXCell",
]

let textRoles: Set<String> = ["AXStaticText", "AXHeading", "AXImage", "AXGroup"]

struct AXNode {
    let depth: Int
    let role: String
    let subrole: String?
    let title: String?
    let description: String?
    let value: String?
    let placeholder: String?
    let identifier: String?
    let x: Double
    let y: Double
    let w: Double
    let h: Double
    let enabled: Bool
    let focused: Bool

    var line: String {
        var parts: [String] = [role.replacingOccurrences(of: "AX", with: "")]
        if let t = title { parts.append("\"\(t)\"") }
        if let d = description, d != title { parts.append("desc=\"\(d)\"") }
        if let v = value, v != title { parts.append("value=\"\(v)\"") }
        if let p = placeholder { parts.append("placeholder=\"\(p)\"") }
        if let id = identifier, id != title, id != description, id != value { parts.append("id=\"\(id)\"") }
        var flags: [String] = []
        if focused { flags.append("focused") }
        if !enabled { flags.append("disabled") }
        let flagText = flags.isEmpty ? "" : " [\(flags.joined(separator: ","))]"
        let indent = String(repeating: "  ", count: depth)
        let cx = Int((x + w / 2).rounded())
        let cy = Int((y + h / 2).rounded())
        return "\(indent)\(parts.joined(separator: " ")) @(\(cx),\(cy)) \(Int(w.rounded()))x\(Int(h.rounded()))\(flagText)"
    }
}

func axTree() -> Never {
    requireAccessibility()
    let maxDepth = max(0, min(30, Int(opt("--depth") ?? "8") ?? 8))
    let maxNodes = max(1, min(300, Int(opt("--max-nodes") ?? "120") ?? 120))
    let includeAll = flag("--all")
    let wantJSON = flag("--json")

    let appQuery = opt("--app")
    guard let app = findRunningApplication(appQuery) else {
        if let appQuery = appQuery {
            fail("no running application matches \(appQuery)", code: "app_not_found")
        }
        fail("no frontmost application", code: "app_not_found")
    }
    if let expected = opt("--expect-bundle"), !expected.isEmpty {
        let actual = app.bundleIdentifier ?? ""
        if actual != expected {
            let got = actual.isEmpty ? (app.localizedName ?? "unknown") : actual
            fail("target application bundle mismatch: expected \(expected), got \(got)", code: "bundle_mismatch")
        }
    }
    let pid = app.processIdentifier
    let appEl = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(appEl, 2.0)

    var root = appEl
    var windowTitle: String?
    if let win = axElement(appEl, kAXFocusedWindowAttribute as CFString) {
        root = win
    } else if let win = axElement(appEl, kAXMainWindowAttribute as CFString) {
        root = win
    } else if let value = axValue(appEl, kAXWindowsAttribute as CFString), let wins = value as? [AXUIElement], let first = wins.first {
        root = first
    }
    if root !== appEl {
        windowTitle = cleanText(axString(root, kAXTitleAttribute as CFString), limit: 60)
    }

    var nodes: [AXNode] = []
    var visited = 0
    var emitted = 0

    func visit(_ el: AXUIElement, depth: Int) {
        if nodes.count >= maxNodes || depth > maxDepth { return }
        visited += 1
        if visited > maxNodes * 8 { return }

        let role = axString(el, kAXRoleAttribute as CFString) ?? ""
        let subrole = axString(el, kAXSubroleAttribute as CFString)
        let title = cleanText(axString(el, kAXTitleAttribute as CFString))
        let description = cleanText(axString(el, kAXDescriptionAttribute as CFString))
        let value = cleanText(axString(el, kAXValueAttribute as CFString))
        let placeholder = cleanText(axString(el, kAXPlaceholderValueAttribute as CFString))
        let identifier = cleanText(axString(el, kAXIdentifierAttribute as CFString))
        let enabled = axBool(el, kAXEnabledAttribute as CFString) ?? true
        let focused = axBool(el, kAXFocusedAttribute as CFString) ?? false

        let actionable = actionableRoles.contains(role)
        let hasText = title != nil || description != nil || value != nil || placeholder != nil
        let interesting = actionable || (textRoles.contains(role) && hasText)
        let worthEmitting = includeAll || interesting

        var emittedHere = false
        if worthEmitting, let pos = axPoint(el, kAXPositionAttribute as CFString), let size = axSize(el) {
            // Skip zero-size invisible helpers unless they are actionable.
            if actionable || (size.width > 0 && size.height > 0) {
                nodes.append(AXNode(
                    depth: depth, role: role, subrole: subrole,
                    title: title, description: description, value: value,
                    placeholder: placeholder, identifier: identifier,
                    x: Double(pos.x), y: Double(pos.y),
                    w: Double(size.width), h: Double(size.height),
                    enabled: enabled, focused: focused
                ))
                emitted += 1
                emittedHere = true
            }
        }
        _ = emittedHere

        for child in axChildren(el) {
            if nodes.count >= maxNodes { break }
            visit(child, depth: depth + 1)
        }
    }

    visit(root, depth: 0)

    let appName = app.localizedName ?? "pid \(pid)"
    let maxTextBytes = 30 * 1024
    var lines: [String] = []
    var usedBytes = 0
    var truncated = false
    for node in nodes {
        let line = node.line
        let lineBytes = line.utf8.count + 1
        // Leave room for the header and suffix.
        if usedBytes + lineBytes > maxTextBytes - 1024 {
            truncated = true
            break
        }
        lines.append(line)
        usedBytes += lineBytes
    }
    let header = "app: \(appName) (pid \(pid))" + (windowTitle.map { " window: \"\($0)\"" } ?? "") +
        " | nodes: \(lines.count)" + (truncated ? " (truncated from \(nodes.count), 30KB cap)" : "") +
        " | @(x,y) 是元素中心点的全局逻辑坐标，可直接传给 desktop_click（不要传 display）"
    let text = header + "\n" + lines.joined(separator: "\n")

    if wantJSON {
        let shown = Array(nodes.prefix(lines.count))
        let jsonNodes: [[String: Any]] = shown.map { n in
            [
                "depth": n.depth, "role": n.role, "subrole": n.subrole as Any,
                "title": n.title as Any, "description": n.description as Any,
                "value": n.value as Any, "placeholder": n.placeholder as Any,
                "identifier": n.identifier as Any,
                "x": n.x, "y": n.y, "w": n.w, "h": n.h,
                "centerX": Int((n.x + n.w / 2).rounded()), "centerY": Int((n.y + n.h / 2).rounded()),
                "enabled": n.enabled, "focused": n.focused,
            ]
        }
        succeed(["app": appName, "pid": pid, "window": windowTitle ?? "", "nodeCount": lines.count, "truncated": truncated, "nodes": jsonNodes, "text": text])
    }

    succeed(["app": appName, "pid": pid, "window": windowTitle ?? "", "nodeCount": lines.count, "truncated": truncated, "text": text])
}

// MARK: - Keyboard

let keyCodes: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
    "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26,
    "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
    "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45,
    "m": 46, ".": 47, "`": 50,
    "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "backspace": 51,
    "escape": 53, "esc": 53, "forwarddelete": 117,
    "left": 123, "right": 124, "down": 125, "up": 126,
    "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
    "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
    "minus": 27, "equal": 24, "comma": 43, "period": 47, "slash": 44,
    "semicolon": 41, "quote": 39, "backslash": 42, "leftbracket": 33, "rightbracket": 30, "grave": 50,
]

let shiftedSymbols: [String: String] = [
    "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8",
    "(": "9", ")": "0", "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";",
    "\"": "'", "<": ",", ">": ".", "?": "/", "~": "`",
]

func modifierFlag(_ token: String) -> CGEventFlags? {
    switch token.lowercased() {
    case "cmd", "command", "meta", "super", "⌘": return .maskCommand
    case "shift", "⇧": return .maskShift
    case "alt", "opt", "option", "⌥": return .maskAlternate
    case "ctrl", "control", "⌃": return .maskControl
    case "fn": return .maskSecondaryFn
    default: return nil
    }
}

func resolveKeyToken(_ token: String) -> (code: CGKeyCode, autoShift: Bool)? {
    let lower = token.lowercased()
    if let code = keyCodes[lower] { return (code, false) }
    if token.count == 1 {
        let ch = String(token)
        if let code = keyCodes[lower] { return (code, false) }
        if let base = shiftedSymbols[ch] , let code = keyCodes[base] { return (code, true) }
    }
    return nil
}

func postKey(code: CGKeyCode, flags: CGEventFlags, source: CGEventSource, holdMicros: UInt32 = 30_000) {
    if let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true) {
        down.flags = flags
        down.post(tap: .cghidEventTap)
    }
    usleep(holdMicros)
    if let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) {
        up.flags = flags
        up.post(tap: .cghidEventTap)
    }
}

func typeText(_ text: String) -> Never {
    requireAccessibility()
    verifyFrontmostBundle(opt("--expect-bundle"))
    checkCancelled()
    let source = CGEventSource(stateID: .hidSystemState)!
    let lines = text.components(separatedBy: "\n")
    for (lineIndex, line) in lines.enumerated() {
        if lineIndex > 0 {
            checkCancelled()
            postKey(code: 36, flags: [], source: source, holdMicros: 20_000)
            interruptibleSleep(25_000)
        }
        let chars = Array(line)
        var idx = 0
        while idx < chars.count {
            checkCancelled()
            let end = min(idx + 16, chars.count)
            let chunk = String(chars[idx..<end])
            let utf16 = Array(chunk.utf16)
            if let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true) {
                utf16.withUnsafeBufferPointer { buf in
                    down.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: buf.baseAddress!)
                }
                down.post(tap: .cghidEventTap)
            }
            usleep(8_000)
            if let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) {
                utf16.withUnsafeBufferPointer { buf in
                    up.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: buf.baseAddress!)
                }
                up.post(tap: .cghidEventTap)
            }
            interruptibleSleep(8_000)
            idx = end
        }
    }
    checkCancelled()
    succeed(["typed": text.count])
}

func pressKey() -> Never {
    requireAccessibility()
    checkCancelled()
    let combo = opt("--combo")
    let keyArg = opt("--key")
    let modsArg = opt("--mods")

    var tokens: [String] = []
    if let combo = combo {
        tokens = combo.split(separator: "+").map { String($0) }
        // Allow a literal "+" as the final key, e.g. "cmd++".
        if combo.hasSuffix("++") { tokens = tokens.filter { !$0.isEmpty } + ["+"] }
    } else if let keyArg = keyArg {
        tokens = (modsArg ?? "").split(separator: ",").map { String($0) } + [keyArg]
    } else {
        fail("provide --combo or --key", code: "bad_args")
    }
    guard let keyToken = tokens.last else { fail("empty key combo", code: "bad_args") }
    var flags: CGEventFlags = []
    for t in tokens.dropLast() {
        guard let f = modifierFlag(t) else { fail("unknown modifier \(t)", code: "bad_args") }
        flags.insert(f)
    }
    let resolved: (code: CGKeyCode, autoShift: Bool)
    if let r = resolveKeyToken(keyToken) {
        resolved = r
    } else if keyToken == "+" {
        resolved = (24, true) // shift + "="
    } else {
        fail("unknown key \(keyToken)", code: "bad_args")
    }
    if resolved.autoShift { flags.insert(.maskShift) }
    verifyFrontmostBundle(opt("--expect-bundle"))
    let source = CGEventSource(stateID: .hidSystemState)!
    postKey(code: resolved.code, flags: flags, source: source)
    checkCancelled()
    succeed(["combo": tokens.joined(separator: "+"), "keyCode": Int(resolved.code)])
}

// MARK: - Scroll

func scrollWheel() -> Never {
    requireAccessibility()
    verifyFrontmostBundle(opt("--expect-bundle"))
    checkCancelled()
    let dx = Int(opt("--dx") ?? "0") ?? 0
    let dy = Int(opt("--dy") ?? "0") ?? 0
    let source = CGEventSource(stateID: .hidSystemState)!

    if let xs = opt("--x"), let ys = opt("--y"), let x = Double(xs), let y = Double(ys) {
        let displayIndex = opt("--display").flatMap { Int($0) }
        moveMouse(to: resolvePoint(x: x, y: y, displayIndex: displayIndex), source: source)
        verifyFrontmostBundle(opt("--expect-bundle"))
    }

    if dx == 0 && dy == 0 { succeed(["dx": 0, "dy": 0]) }
    // API convention: positive dy scrolls the page down (content moves up) -> negate for CGEvent.
    if let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: Int32(-dy), wheel2: Int32(-dx), wheel3: 0) {
        event.post(tap: .cghidEventTap)
    }
    checkCancelled()
    succeed(["dx": dx, "dy": dy])
}

func releaseAllInputs() -> Never {
    requireAccessibility()
    let source = CGEventSource(stateID: .hidSystemState)!
    let loc = CGEvent(source: nil)?.location ?? .zero
    let mouseUps: [(CGMouseButton, CGEventType)] = [
        (.left, .leftMouseUp), (.right, .rightMouseUp), (.center, .otherMouseUp),
    ]
    for (button, type) in mouseUps {
        if let up = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: loc, mouseButton: button) {
            up.flags = []
            up.post(tap: .cghidEventTap)
        }
    }
    for keyCode: CGKeyCode in [55, 56, 58, 59, 63] {
        if let up = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false) {
            up.flags = []
            up.post(tap: .cghidEventTap)
        }
        usleep(5_000)
    }
    succeed(["released": true])
}

// MARK: - Status / permissions

func status() -> Never {
    let displays = activeDisplays().map { $0.json }
    succeed([
        "accessibility": AXIsProcessTrusted(),
        "screenRecording": CGPreflightScreenCaptureAccess(),
        "platform": "macOS",
        "displays": displays,
    ])
}

func requestPermissions() -> Never {
    let ax = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
    let sr = CGRequestScreenCaptureAccess()
    succeed(["accessibility": ax, "screenRecording": sr])
}

// MARK: - Activity overlay

let overlayStatePath = (NSTemporaryDirectory() as NSString).appendingPathComponent("opencode-cua-overlay.state")
let overlayPidPath = (NSTemporaryDirectory() as NSString).appendingPathComponent("opencode-cua-overlay.pid")

func showOverlay() -> Never {
    let ttlMs = max(300, min(30_000, Int(opt("--ttl") ?? "3000") ?? 3000))
    let now = Date().timeIntervalSince1970
    try? String(format: "%.3f", now).write(toFile: overlayStatePath, atomically: true, encoding: .utf8)
    if let pidText = try? String(contentsOfFile: overlayPidPath, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines),
       let pid = Int32(pidText), pid > 0, kill(pid, 0) == 0 {
        succeed(["shown": true, "spawned": false])
    }
    var exe = CommandLine.arguments[0]
    if !exe.hasPrefix("/") {
        exe = (FileManager.default.currentDirectoryPath as NSString).appendingPathComponent(exe)
    }
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: exe)
    proc.arguments = ["overlay-run", "--state", overlayStatePath, "--pid", overlayPidPath, "--ttl", String(ttlMs)]
    proc.standardInput = FileHandle.nullDevice
    proc.standardOutput = FileHandle.nullDevice
    proc.standardError = FileHandle.nullDevice
    do {
        try proc.run()
    } catch {
        fail("failed to start overlay: \(error.localizedDescription)", code: "overlay_failed")
    }
    succeed(["shown": true, "spawned": true])
}

final class OverlayWindow: NSWindow {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

final class GlowView: NSView {
    override var isOpaque: Bool { false }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        let b = bounds
        guard b.width > 120, b.height > 120 else { return }

        // Window extends 30pt beyond the visible screen on each side.
        let screen = b.insetBy(dx: 30, dy: 30)
        ctx.saveGState()
        ctx.setLineJoin(.round)

        // Glow sources are placed just OUTSIDE the visible screen: their strokes are off-screen and
        // only the blurred shadow bleeds inward, producing a pure edge-to-center gradient with no hard line.
        func glow(inset: CGFloat, lineWidth: CGFloat, corner: CGFloat, blur: CGFloat, color: NSColor) {
            let rect = screen.insetBy(dx: -inset, dy: -inset)
            let path = CGPath(roundedRect: rect, cornerWidth: corner, cornerHeight: corner, transform: nil)
            ctx.saveGState()
            ctx.setShadow(offset: .zero, blur: blur, color: color.cgColor)
            ctx.setStrokeColor(color.withAlphaComponent(1.0).cgColor)
            ctx.setLineWidth(lineWidth)
            ctx.addPath(path)
            ctx.strokePath()
            ctx.restoreGState()
        }

        // 1. Wide indigo-blue haze reaching far inward.
        glow(inset: 18, lineWidth: 24, corner: 68, blur: 84, color: NSColor(calibratedRed: 0.14, green: 0.36, blue: 1.0, alpha: 0.55))
        // 2. Mid blue glow.
        glow(inset: 11, lineWidth: 14, corner: 58, blur: 50, color: NSColor(calibratedRed: 0.16, green: 0.50, blue: 1.0, alpha: 0.68))
        // 3. Tighter azure glow right at the edge.
        glow(inset: 5, lineWidth: 8, corner: 50, blur: 26, color: NSColor(calibratedRed: 0.25, green: 0.66, blue: 1.0, alpha: 0.78))

        ctx.restoreGState()
    }
}

final class OverlayDelegate: NSObject, NSApplicationDelegate {
    let statePath: String
    let pidPath: String
    let ttl: TimeInterval
    var windows: [NSWindow] = []
    var timer: Timer?
    var fadingOut = false

    init(statePath: String, pidPath: String, ttlMs: Int) {
        self.statePath = statePath
        self.pidPath = pidPath
        self.ttl = Double(ttlMs) / 1000.0
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        try? "\(getpid())".write(toFile: pidPath, atomically: true, encoding: .utf8)
        NSApp.setActivationPolicy(.accessory)
        for screen in NSScreen.screens {
            let frame = screen.frame.insetBy(dx: -30, dy: -30)
            let window = OverlayWindow(contentRect: frame, styleMask: [.borderless], backing: .buffered, defer: false)
            window.isOpaque = false
            window.backgroundColor = .clear
            window.hasShadow = false
            window.ignoresMouseEvents = true
            window.acceptsMouseMovedEvents = false
            window.isMovableByWindowBackground = false
            window.level = .screenSaver
            window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
            window.alphaValue = 0
            let view = GlowView(frame: NSRect(origin: .zero, size: frame.size))
            window.contentView = view
            window.orderFrontRegardless()
            windows.append(window)
        }
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.22
            for w in windows { w.animator().alphaValue = 1 }
        }
        let t = Timer(timeInterval: 0.06, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(t, forMode: .common)
        timer = t
    }

    func tick() {
        if fadingOut { return }
        let now = Date().timeIntervalSince1970
        let raw = (try? String(contentsOfFile: statePath, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let last = Double(raw) ?? 0
        if last <= 0 || now - last > ttl {
            beginFadeOut()
            return
        }
        // Smooth breathing: visible dim/bright cycle (~3.1s period), never fully off.
        let wave = 0.5 + 0.5 * sin(now * 2.0)
        let breath = wave * wave * (3.0 - 2.0 * wave)
        let alpha = 0.52 + 0.48 * breath
        for w in windows { w.alphaValue = CGFloat(alpha) }
    }

    func beginFadeOut() {
        fadingOut = true
        timer?.invalidate()
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.45
            for w in windows { w.animator().alphaValue = 0 }
        }, completionHandler: {
            NSApp.terminate(nil)
        })
    }

    func applicationWillTerminate(_ notification: Notification) {
        let raw = (try? String(contentsOfFile: pidPath, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if raw == "\(getpid())" {
            try? FileManager.default.removeItem(atPath: pidPath)
        }
    }
}

func runOverlay(statePath: String, pidPath: String, ttlMs: Int) -> Never {
    let app = NSApplication.shared
    let delegate = OverlayDelegate(statePath: statePath, pidPath: pidPath, ttlMs: ttlMs)
    app.delegate = delegate
    app.run()
    exit(0)
}

// MARK: - Dispatch

if ["click", "drag", "type", "key", "scroll"].contains(command) {
    installCancelHandlers()
}

switch command {
case "status":
    status()
case "app-info":
    printAppInfo()
case "release-all":
    releaseAllInputs()
case "overlay":
    showOverlay()
case "overlay-run":
    runOverlay(
        statePath: opt("--state") ?? overlayStatePath,
        pidPath: opt("--pid") ?? overlayPidPath,
        ttlMs: Int(opt("--ttl") ?? "3000") ?? 3000
    )
case "request-permissions":
    requestPermissions()
case "screens":
    succeed(["displays": activeDisplays().map { $0.json }])
case "screenshot":
    captureScreenshot()
case "click":
    clickMouse()
case "drag":
    dragMouse()
case "ax-tree":
    axTree()
case "type":
    typeText(requireOpt("--text"))
case "key":
    pressKey()
case "scroll":
    scrollWheel()
default:
    fail("unknown command \(command)", code: "bad_args")
}
