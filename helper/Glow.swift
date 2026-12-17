import AppKit

private final class GlowWindow: NSWindow {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

private final class GlowView: NSView {
    var mode = "off" {
        didSet { if oldValue != mode { needsDisplay = true } }
    }

    override var isOpaque: Bool { false }

    override func draw(_ dirtyRect: NSRect) {
        guard let context = NSGraphicsContext.current?.cgContext else { return }
        let foreground = mode == "foreground"
        // The stroke stays outside the screen, leaving just its soft shadow.
        func edge(_ offset: CGFloat, _ blur: CGFloat, _ color: NSColor) {
            context.setShadow(offset: .zero, blur: blur, color: color.cgColor)
            context.setLineWidth(offset * 1.6)
            let rect = bounds.insetBy(dx: -offset, dy: -offset)
            context.addPath(CGPath(roundedRect: rect, cornerWidth: 36, cornerHeight: 36, transform: nil))
            context.strokePath()
        }
        if foreground {
            edge(18, 76, NSColor(calibratedRed: 1, green: 0.16, blue: 0.16, alpha: 0.85))
            edge(8, 30, NSColor(calibratedRed: 1, green: 0.32, blue: 0.32, alpha: 0.95))
        } else {
            // Lower alpha keeps the background glow soft while the notice stays readable.
            edge(18, 76, NSColor(calibratedRed: 0.12, green: 0.32, blue: 1, alpha: 0.45))
            edge(8, 30, NSColor(calibratedRed: 0.14, green: 0.65, blue: 1, alpha: 0.55))
        }
        guard mode == "background" || foreground else { return }
        context.setShadow(offset: .zero, blur: 0, color: nil)

        let text = foreground ? "opencode正在使用你的电脑，请不要操作" : "opencode正在后台使用你的电脑，不影响你的使用"
        let style = NSMutableParagraphStyle()
        style.alignment = .center
        let attributed = NSAttributedString(string: text, attributes: [
            .font: NSFont.systemFont(ofSize: 17, weight: .semibold),
            .foregroundColor: NSColor.white,
            .paragraphStyle: style,
        ])
        let textSize = attributed.size()
        let paddingX: CGFloat = 22
        let paddingY: CGFloat = 11
        let size = NSSize(width: ceil(textSize.width) + paddingX * 2, height: ceil(textSize.height) + paddingY * 2)
        let topInset = max(24, safeAreaInsets.top + 12)
        let rect = NSRect(
            x: floor((bounds.width - size.width) / 2),
            y: floor(bounds.height - topInset - size.height),
            width: size.width,
            height: size.height,
        )
        let pill = NSBezierPath(roundedRect: rect, xRadius: size.height / 2, yRadius: size.height / 2)
        NSColor(calibratedWhite: 0.05, alpha: 0.92).setFill()
        pill.fill()
        (foreground
            ? NSColor(calibratedRed: 1, green: 0.3, blue: 0.3, alpha: 0.95)
            : NSColor(calibratedRed: 0.25, green: 0.6, blue: 1, alpha: 0.95)).setStroke()
        pill.lineWidth = 1.5
        pill.stroke()
        attributed.draw(in: rect.insetBy(dx: paddingX, dy: paddingY))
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
                let view = GlowView(frame: NSRect(origin: .zero, size: screen.frame.size))
                view.mode = mode
                window.contentView = view
                return window
            }
        }
        alpha = max(alpha, mode == "foreground" ? 0.85 : 0.6)
        for window in windows {
            (window.contentView as? GlowView)?.mode = mode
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
        let brightness: CGFloat
        if mode == "foreground" {
            brightness = 0.85 + 0.15 * wave
        } else if mode == "background" {
            brightness = 0.6 + 0.2 * wave
        } else {
            brightness = 0
        }
        alpha += (brightness - alpha) * 0.35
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
