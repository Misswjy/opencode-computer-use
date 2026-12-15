import AppKit

final class WindowPair: NSObject, NSApplicationDelegate {
    var windows: [NSWindow] = []
    var edits: [NSTextField] = []
    var presses = [0, 0]
    var activated = false

    func applicationDidBecomeActive(_ notification: Notification) {
        activated = true
    }

    func show(_ id: String, on screen: NSScreen) -> [String: Any] {
        let area = screen.visibleFrame
        let width = id == "A" ? 384 : min(1400, area.width - 40)
        let rect = NSRect(x: area.minX + 12, y: area.minY + (id == "A" ? 12 : 270), width: width, height: 190)
        let window = NSWindow(contentRect: rect, styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "OC Window \(id)"
        window.backgroundColor = id == "A" ? .green : .blue
        let button = NSButton(title: "Action-\(id)", target: self, action: #selector(pressed(_:)))
        button.tag = windows.count
        button.frame = NSRect(x: 12, y: 12, width: 120, height: 36)
        window.contentView?.addSubview(button)
        let edit = NSTextField(frame: NSRect(x: 12, y: 56, width: 120, height: 26))
        edit.setAccessibilityLabel("Edit-\(id)")
        window.contentView?.addSubview(edit)
        edits.append(edit)
        window.orderBack(nil)
        windows.append(window)
        return [
            "windowId": String(window.windowNumber),
            "contentWidth": rect.width, "contentHeight": rect.height,
            "dpi": 72 * window.backingScaleFactor,
            "secondary": window.screen != NSScreen.screens.first,
        ]
    }

    @objc func pressed(_ button: NSButton) {
        presses[button.tag] += 1
    }

    func state(_ index: Int) -> [String: Any] {
        ["presses": presses[index], "text": edits[index].stringValue]
    }

    func report(_ a: [String: Any], _ b: [String: Any]) {
        let data = try! JSONSerialization.data(withJSONObject: ["A": a, "B": b])
        FileHandle.standardOutput.write(data + Data([10]))
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let screens = NSScreen.screens
        let a = show("A", on: screens[0])
        let b = show("B", on: screens.count > 1 ? screens[1] : screens[0])
        report(a, b)
        DispatchQueue.global().async {
            while let command = readLine(), command == "state" || command == "resize" {
                DispatchQueue.main.sync {
                    if command == "resize" {
                        var rect = self.windows[1].frame
                        rect.size.width -= 80
                        self.windows[1].setFrame(rect, display: true)
                    }
                    self.report(self.state(0), self.state(1))
                }
            }
            DispatchQueue.main.async { exit(self.activated ? 1 : 0) }
        }
    }
}

let app = NSApplication.shared
let pair = WindowPair()
app.setActivationPolicy(.accessory)
app.delegate = pair
app.run()
exit(pair.activated ? 1 : 0)
