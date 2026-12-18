import AppKit

private final class GlowWindow: NSWindow {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

private final class CursorWindow: NSWindow {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

private final class CursorView: NSView {
    let tip = NSPoint(x: 40, y: 88)
    var foreground = false { didSet { if oldValue != foreground { needsDisplay = true } } }
    var ripple: CGFloat = -1 { didSet { if oldValue != ripple { needsDisplay = true } } }

    override var isOpaque: Bool { false }

    override func draw(_ dirtyRect: NSRect) {
        guard let context = NSGraphicsContext.current?.cgContext else { return }
        let accent = foreground
            ? NSColor(calibratedRed: 1, green: 0.32, blue: 0.32, alpha: 1)
            : NSColor(calibratedRed: 0.25, green: 0.65, blue: 1, alpha: 1)
        if ripple >= 0 && ripple <= 1 {
            let radius = 5 + ripple * 24
            context.setStrokeColor(accent.withAlphaComponent((1 - ripple) * 0.9).cgColor)
            context.setLineWidth(2.5)
            context.strokeEllipse(in: CGRect(
                x: tip.x - radius, y: tip.y - radius, width: radius * 2, height: radius * 2,
            ))
        }
        let path = NSBezierPath()
        path.move(to: tip)
        path.line(to: NSPoint(x: tip.x, y: tip.y - 24))
        path.line(to: NSPoint(x: tip.x + 6, y: tip.y - 18))
        path.line(to: NSPoint(x: tip.x + 13, y: tip.y - 32))
        path.line(to: NSPoint(x: tip.x + 19, y: tip.y - 29))
        path.line(to: NSPoint(x: tip.x + 12, y: tip.y - 15))
        path.line(to: NSPoint(x: tip.x + 21, y: tip.y - 15))
        path.close()
        context.saveGState()
        context.setShadow(offset: CGSize(width: 0, height: -2), blur: 4, color: NSColor.black.withAlphaComponent(0.45).cgColor)
        context.setFillColor(NSColor(calibratedWhite: 0.08, alpha: 0.95).cgColor)
        path.fill()
        context.restoreGState()
        context.setStrokeColor(NSColor.white.withAlphaComponent(0.95).cgColor)
        context.setLineWidth(2)
        path.stroke()
    }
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
    var cursorWindow: CursorWindow?
    var cursorView: CursorView?
    var pointerTimer: Timer?
    var pointerCurrent: NSPoint?
    var pointerStart = NSPoint.zero
    var pointerTarget = NSPoint.zero
    var pointerStartedAt: TimeInterval = 0
    let pointerDuration: TimeInterval = 0.16
    var rippleStartedAt: TimeInterval = -1

    private func quartzPoint(_ x: Double, _ y: Double) -> NSPoint {
        let primary = NSScreen.screens.first(where: { $0.frame.origin == .zero }) ?? NSScreen.main ?? NSScreen.screens.first
        let height = primary?.frame.height ?? 0
        return NSPoint(x: CGFloat(x), y: height - CGFloat(y))
    }

    private func ensureCursorWindow() {
        if cursorWindow != nil { return }
        let size = NSSize(width: 128, height: 128)
        let window = CursorWindow(
            contentRect: NSRect(origin: .zero, size: size), styleMask: .borderless, backing: .buffered, defer: false,
        )
        window.isOpaque = false
        window.backgroundColor = .clear
        window.hasShadow = false
        window.ignoresMouseEvents = true
        window.level = .screenSaver
        window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        let view = CursorView(frame: NSRect(origin: .zero, size: size))
        window.contentView = view
        cursorWindow = window
        cursorView = view
    }

    private func positionPointer() {
        guard let point = pointerCurrent, let window = cursorWindow, let view = cursorView else { return }
        window.setFrameOrigin(NSPoint(x: point.x - view.tip.x, y: point.y - view.tip.y))
    }

    private func startPointerTimer() {
        guard pointerTimer == nil else { return }
        pointerTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 60.0, repeats: true) { [weak self] _ in
            self?.pointerTick()
        }
    }

    private func hidePointer() {
        pointerTimer?.invalidate()
        pointerTimer = nil
        cursorWindow?.orderOut(nil)
        pointerCurrent = nil
        pointerStartedAt = 0
        rippleStartedAt = -1
    }

    private func handlePointer(_ command: String) {
        let parts = command.split(separator: " ")
        guard parts.count == 4, let x = Double(parts[1]), let y = Double(parts[2]) else { return }
        let now = ProcessInfo.processInfo.systemUptime
        let target = quartzPoint(x, y)
        if let current = pointerCurrent {
            pointerStart = current
            pointerTarget = target
            pointerStartedAt = now
            rippleStartedAt = -1
        } else {
            pointerCurrent = target
            pointerStartedAt = 0
            rippleStartedAt = now
        }
        ensureCursorWindow()
        cursorView?.foreground = mode == "foreground"
        cursorView?.ripple = -1
        positionPointer()
        cursorWindow?.alphaValue = alpha > 0 ? alpha : (mode == "foreground" ? 0.85 : 0.6)
        cursorWindow?.orderFrontRegardless()
        startPointerTimer()
    }

    private func pointerTick() {
        let now = ProcessInfo.processInfo.systemUptime
        if pointerStartedAt > 0 {
            let progress = min(1, max(0, (now - pointerStartedAt) / pointerDuration))
            let eased = 1 - pow(1 - progress, 3)
            pointerCurrent = NSPoint(
                x: pointerStart.x + (pointerTarget.x - pointerStart.x) * CGFloat(eased),
                y: pointerStart.y + (pointerTarget.y - pointerStart.y) * CGFloat(eased),
            )
            positionPointer()
            if progress >= 1 {
                pointerCurrent = pointerTarget
                pointerStartedAt = 0
                rippleStartedAt = now
            }
        }
        if rippleStartedAt >= 0 {
            let progress = (now - rippleStartedAt) / 0.38
            if progress <= 1 {
                cursorView?.ripple = CGFloat(progress)
                return
            }
            rippleStartedAt = -1
            cursorView?.ripple = -1
        }
        if pointerStartedAt == 0 && rippleStartedAt < 0 {
            pointerTimer?.invalidate()
            pointerTimer = nil
        }
    }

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
            hidePointer()
            timer?.invalidate()
            timer = nil
            return
        }
        if command.hasPrefix("pointer ") {
            handlePointer(command)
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
        cursorView?.foreground = mode == "foreground"
        cursorWindow?.alphaValue = alpha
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
        cursorWindow?.alphaValue = alpha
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
