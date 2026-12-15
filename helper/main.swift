import AppKit
import ApplicationServices
import Foundation

let args = Array(CommandLine.arguments.dropFirst())

func respond(_ value: [String: Any]) -> Never {
    let data = try! JSONSerialization.data(withJSONObject: value)
    FileHandle.standardOutput.write(data)
    exit(0)
}

func identify(_ app: NSRunningApplication, query: String? = nil) -> [String: Any]? {
    guard !app.isTerminated, app.processIdentifier > 0,
          let url = app.bundleURL, let id = app.bundleIdentifier, !id.isEmpty,
          Bundle(url: url)?.bundleIdentifier == id,
          let started = app.launchDate else { return nil }
    let bundleName = url.deletingPathExtension().lastPathComponent
    let name = app.localizedName ?? bundleName
    if let query, ![id, name, bundleName].contains(where: { $0.caseInsensitiveCompare(query) == .orderedSame }) {
        return nil
    }
    return [
        "appId": id, "name": name, "pid": app.processIdentifier,
        "started": String(started.timeIntervalSince1970),
    ]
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
    if let bounds = record[kCGWindowBounds as String] as? [String: Any],
       let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) {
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
case "status":
    respond(["accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess()])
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
    respond(["code": "bad_args", "reason": "Expected status, resolve or verify."])
}
