import AppKit

private final class GlowWindow: NSWindow {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

private final class GlowView: NSView {
    override var isOpaque: Bool { false }

    override func draw(_ dirtyRect: NSRect) {
        guard let context = NSGraphicsContext.current?.cgContext else { return }
        // The stroke stays outside the screen, leaving just its soft shadow.
        func edge(_ offset: CGFloat, _ blur: CGFloat, _ color: NSColor) {
            context.setShadow(offset: .zero, blur: blur, color: color.cgColor)
            context.setLineWidth(offset * 1.6)
            let rect = bounds.insetBy(dx: -offset, dy: -offset)
            context.addPath(CGPath(roundedRect: rect, cornerWidth: 36, cornerHeight: 36, transform: nil))
            context.strokePath()
        }
        edge(18, 76, NSColor(calibratedRed: 0.12, green: 0.32, blue: 1, alpha: 0.85))
        edge(8, 30, NSColor(calibratedRed: 0.14, green: 0.65, blue: 1, alpha: 0.95))
    }
}

private final class Glow: NSObject, NSApplicationDelegate {
    var windows: [GlowWindow] = []
    var mode = "off"
    var alpha = 0.0
    var timer: Timer?
    var renewed = ProcessInfo.processInfo.systemUptime

    func applicationDidFinishLaunching(_ notification: Notification) {
        DispatchQueue.global().async {
            while let command = readLine() {
                DispatchQueue.main.sync {
                    self.update(command)
                    FileHandle.standardOutput.write(Data("\(command)\n".utf8))
                }
            }
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }
    }

    func applicationDidChangeScreenParameters(_ notification: Notification) {
        windows.forEach { $0.orderOut(nil) }
        windows.removeAll()
        if mode != "off" { update(mode) }
    }

    func update(_ command: String) {
        renewed = ProcessInfo.processInfo.systemUptime
        if command == "renew" { return }
        if command == "hide" {
            // Main-display capture must not include even one fading frame.
            mode = "off"
            alpha = 0
            windows.forEach { $0.orderOut(nil) }
            timer?.invalidate()
            timer = nil
            return
        }
        mode = command
        if mode == "off" { return }
        if windows.isEmpty {
            windows = NSScreen.screens.map { screen in
                let window = GlowWindow(contentRect: screen.frame, styleMask: .borderless, backing: .buffered, defer: false)
                window.isOpaque = false
                window.backgroundColor = .clear
                window.hasShadow = false
                window.ignoresMouseEvents = true
                window.level = .screenSaver
                window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
                window.contentView = GlowView(frame: NSRect(origin: .zero, size: screen.frame.size))
                return window
            }
        }
        alpha = max(alpha, mode == "foreground" ? 0.8 : 0.32)
        for window in windows {
            window.alphaValue = alpha
            if !window.isVisible { window.orderFrontRegardless() }
        }
        if timer == nil {
            timer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in self.tick() }
        }
    }

    func tick() {
        let now = ProcessInfo.processInfo.systemUptime
        if now - renewed > 12 { mode = "off" }
        let wave = (1 + sin(now * 2)) / 2
        let brightness = mode == "foreground" ? 0.72 + 0.28 * wave : 0.3 + 0.24 * wave
        alpha += ((mode == "off" ? 0 : brightness) - alpha) * 0.35
        if alpha < 0.02 { update("hide") }
        for window in windows { window.alphaValue = alpha }
    }
}

func runGlow() -> Never {
    let app = NSApplication.shared
    let glow = Glow()
    // .prohibited also prevents AppKit from putting the overlay windows on screen.
    app.setActivationPolicy(.accessory)
    app.delegate = glow
    app.run()
    exit(0)
}
