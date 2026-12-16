import AppKit

final class Pad: NSView {
    var downs = 0, moves = 0, ups = 0, wheels = 0
    var shiftedDowns = 0, shiftedMoves = 0
    var lastX = 0
    var onEvent: ((String) -> Void)?

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        downs += 1
        if event.modifierFlags.contains(.shift) { shiftedDowns += 1 }
        onEvent?("down")
    }
    override func mouseDragged(with event: NSEvent) {
        moves += 1
        lastX = Int(event.locationInWindow.x.rounded())
        if event.modifierFlags.contains(.shift) { shiftedMoves += 1 }
        onEvent?("move")
    }
    override func mouseUp(with event: NSEvent) { ups += 1 }
    override func scrollWheel(with event: NSEvent) { wheels += 1 }
}

final class WindowPair: NSObject, NSApplicationDelegate {
    var windows: [NSWindow] = []
    var edits: [NSTextField] = []
    var pads: [Pad] = []
    var sliders: [NSSlider] = []
    var presses = [0, 0]
    var arrows = [0, 0]
    var shifted = [0, 0]
    var changes = [0, 0]
    var watching: String?
    var appKitActivations = 0
    var becameForeground = false
    var cover: NSWindow?

    func applicationDidBecomeActive(_ notification: Notification) {
        // A background AXPress can make the window key inside AppKit without fronting the app.
        appKitActivations += 1
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == getpid() { becameForeground = true }
    }

    func finish(expectForeground: Bool = false) -> Never {
        fputs("AppKit 激活通知：\(appKitActivations) 次，测试应用曾成为系统前台：\(becameForeground)\n", stderr)
        exit(becameForeground == expectForeground ? 0 : 1)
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
        let slider = NSSlider(value: 10, minValue: 0, maxValue: 100, target: nil, action: nil)
        slider.frame = NSRect(x: 12, y: 100, width: 120, height: 26)
        window.contentView?.addSubview(slider)
        sliders.append(slider)
        let pad = Pad(frame: NSRect(x: 160, y: 12, width: 210, height: 70))
        if id == "B" { pad.onEvent = { [weak self] event in self?.notify(event) } }
        window.contentView?.addSubview(pad)
        pads.append(pad)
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
        let pad = pads[index]
        return ["presses": presses[index], "text": edits[index].stringValue, "slider": sliders[index].doubleValue,
                "downs": pad.downs, "moves": pad.moves, "ups": pad.ups, "wheels": pad.wheels,
                "arrows": arrows[index], "shifted": shifted[index], "edits": changes[index],
                "shiftedDowns": pad.shiftedDowns, "shiftedMoves": pad.shiftedMoves, "lastX": pad.lastX]
    }

    func report(_ a: [String: Any], _ b: [String: Any]) {
        let data = try! JSONSerialization.data(withJSONObject: ["A": a, "B": b])
        FileHandle.standardOutput.write(data + Data([10]))
    }

    // The first application callback, not a guessed timer, triggers the cancellation.
    func notify(_ event: String) {
        if watching == "watch-\(event)" {
            watching = nil
            report(state(0), state(1))
        }
    }

    // Only the opt-in foreground test may bring the fixture forward.
    func command(_ command: String) {
        switch command {
        case "watch-down", "watch-move", "watch-text", "watch-arrow":
            watching = command
            return
        case "input-state":
            var b = state(1)
            b["shiftHeld"] = CGEventSource.flagsState(.combinedSessionState).contains(.maskShift)
            b["mouseHeld"] = CGEventSource.buttonState(.combinedSessionState, button: .left)
            b["arrowHeld"] = CGEventSource.keyState(.combinedSessionState, key: 123)
            report(state(0), b)
            return
        case "resize":
            var rect = windows[1].frame
            rect.size.width -= 80
            windows[1].setFrame(rect, display: true)
        case "front-A", "front-B":
            let index = command == "front-A" ? 0 : 1
            NSApp.activate(ignoringOtherApps: true)
            windows[index].makeKeyAndOrderFront(nil)
            windows[index].makeFirstResponder(edits[index])
        case "cover":
            // Present a uniform test surface for primary-display and overlay exclusion checks.
            let window = NSWindow(contentRect: NSScreen.screens[0].frame, styleMask: .borderless, backing: .buffered, defer: false)
            window.level = NSWindow.Level(rawValue: NSWindow.Level.screenSaver.rawValue - 1)
            window.backgroundColor = .darkGray
            window.ignoresMouseEvents = true
            window.orderFrontRegardless()
            cover = window
        case "uncover":
            cover?.orderOut(nil)
            cover = nil
        default: break
        }
        report(state(0), state(1))
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification,
            object: nil, queue: .main) { note in
            let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            if app?.processIdentifier == getpid() { self.becameForeground = true }
        }
        let screens = NSScreen.screens
        let a = show("A", on: screens[0])
        let b = show("B", on: screens.count > 1 ? screens[1] : screens[0])
        for (index, edit) in edits.enumerated() {
            NotificationCenter.default.addObserver(forName: NSControl.textDidChangeNotification, object: edit, queue: .main) { _ in
                self.changes[index] += 1
                if index == 1 { self.notify("text") }
            }
        }
        NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            if event.keyCode == 123, let index = self.windows.firstIndex(where: { $0 == event.window }) {
                self.arrows[index] += 1
                if event.modifierFlags.contains(.shift) { self.shifted[index] += 1 }
                if index == 1 { self.notify("arrow") }
            }
            return event
        }
        report(a, b)
        DispatchQueue.global().async {
            while let command = readLine(), command != "quit" {
                if command == "quit-foreground" {
                    DispatchQueue.main.async { self.finish(expectForeground: true) }
                    return
                }
                DispatchQueue.main.sync { self.command(command) }
            }
            DispatchQueue.main.async { self.finish() }
        }
    }
}

let app = NSApplication.shared
let pair = WindowPair()
app.setActivationPolicy(.accessory)
app.delegate = pair
app.run()
pair.finish()
