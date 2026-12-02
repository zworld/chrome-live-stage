import Cocoa
import CoreGraphics
import WebKit

final class PipPanel: NSPanel {
    // Never auto-close the floating PiP window when pressing Escape.
    override func cancelOperation(_ sender: Any?) {}
}

@MainActor
final class PipDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler, WKNavigationDelegate {
    var panel: PipPanel!
    var webView: WKWebView!
    let targetURL: URL
    var expanded = false
    var isMinimized = false
    var isShown = false
    var normalFrame = NSRect(x: 0, y: 0, width: 468, height: 356)
    private var visibilityTimer: Timer?
    private let frameDefaultsKey = "com.orca.chromeLiveStage.pipFrameV1"
    private let orbSize: CGFloat = 52

    init(url: URL) {
        self.targetURL = url
        super.init()
    }

    private func isOrcaApp(_ app: NSRunningApplication?) -> Bool {
        guard let app = app else { return false }
        if app.bundleIdentifier == "com.stablyai.orca" { return true }
        return app.localizedName == "Orca"
    }

    private func findOrcaApp() -> NSRunningApplication? {
        return NSWorkspace.shared.runningApplications.first { isOrcaApp($0) }
    }

    /// Returns the largest on-screen Orca window frame converted to AppKit (bottom-left origin) coordinates.
    private func getOrcaWindowFrameInCocoa() -> NSRect? {
        guard let orca = findOrcaApp(), !orca.isHidden, !orca.isTerminated else { return nil }
        let orcaPid = orca.processIdentifier
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return nil
        }
        // CoreGraphics origin is top-left of the primary display (the screen with origin (0,0) in AppKit).
        let primaryHeight = NSScreen.screens.first(where: { $0.frame.origin == .zero })?.frame.height
            ?? NSScreen.main?.frame.height
            ?? 900

        var bestRect: NSRect?
        var bestArea: CGFloat = 0
        for info in list {
            guard let ownerPid = info[kCGWindowOwnerPID as String] as? pid_t, ownerPid == orcaPid else { continue }
            let layer = (info[kCGWindowLayer as String] as? Int) ?? 0
            if layer != 0 { continue }
            if let alpha = info[kCGWindowAlpha as String] as? Double, alpha <= 0.01 { continue }
            guard let boundsDict = info[kCGWindowBounds as String] as? [String: Any],
                  let cgRect = CGRect(dictionaryRepresentation: boundsDict as CFDictionary) else {
                continue
            }
            if cgRect.width < 200 || cgRect.height < 150 { continue }
            let area = cgRect.width * cgRect.height
            if area > bestArea {
                bestArea = area
                let cocoaY = primaryHeight - cgRect.origin.y - cgRect.height
                bestRect = NSRect(x: cgRect.origin.x, y: cocoaY, width: cgRect.width, height: cgRect.height)
            }
        }
        return bestRect
    }

    private func shouldBeVisible() -> Bool {
        // Must have a visible on-screen Orca window (not hidden / not minimized to Dock / not quit).
        guard getOrcaWindowFrameInCocoa() != nil else { return false }
        let front = NSWorkspace.shared.frontmostApplication
        let myPid = ProcessInfo.processInfo.processIdentifier
        return isOrcaApp(front) || (front?.processIdentifier == myPid)
    }

    private func clampRect(_ rect: NSRect, minW: CGFloat, minH: CGFloat, preferOrcaBounds: Bool = true) -> NSRect {
        let orcaRect = preferOrcaBounds ? getOrcaWindowFrameInCocoa() : nil
        let screens = NSScreen.screens
        let chosenScreen = screens.max { a, b in
            let ia = a.visibleFrame.intersection(orcaRect ?? rect)
            let ib = b.visibleFrame.intersection(orcaRect ?? rect)
            return (ia.width * ia.height) < (ib.width * ib.height)
        } ?? NSScreen.main

        let vf = chosenScreen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        // Prefer keeping the PiP neatly inside Orca's window when Orca is large enough; otherwise clamp to screen.
        let container: NSRect
        if let orca = orcaRect, orca.width >= minW + 24, orca.height >= minH + 44 {
            let insetOrca = NSRect(
                x: orca.minX + 10,
                y: orca.minY + 26,
                width: max(minW, orca.width - 20),
                height: max(minH, orca.height - 62)
            )
            let inter = insetOrca.intersection(vf)
            container = (inter.width >= minW && inter.height >= minH) ? inter : vf
        } else {
            container = vf
        }

        let pad: CGFloat = preferOrcaBounds && orcaRect != nil ? 4 : 12
        let maxW = max(minW, container.width - pad * 2)
        let maxH = max(minH, container.height - pad * 2)
        let w = min(max(minW, rect.width), maxW)
        let h = min(max(minH, rect.height), maxH)
        let x = max(container.minX + pad, min(rect.origin.x, container.maxX - w - pad))
        let y = max(container.minY + pad, min(rect.origin.y, container.maxY - h - pad))
        return NSRect(x: x, y: y, width: w, height: h)
    }

    private func loadInitialRect() -> NSRect {
        let orcaRect = getOrcaWindowFrameInCocoa()
        let fallbackBounds = orcaRect ?? NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        if let saved = UserDefaults.standard.string(forKey: frameDefaultsKey) {
            let r = NSRectFromString(saved)
            if r.width >= 310 && r.height >= 230 {
                return clampRect(r, minW: 310, minH: 230, preferOrcaBounds: true)
            }
        }
        let width: CGFloat = 468
        let height: CGFloat = 356
        let origin = NSPoint(
            x: fallbackBounds.maxX - width - 18,
            y: fallbackBounds.minY + 34
        )
        return clampRect(NSRect(origin: origin, size: NSSize(width: width, height: height)), minW: 310, minH: 230, preferOrcaBounds: true)
    }

    private func saveNormalFrame() {
        guard let p = panel, !isMinimized else { return }
        if p.frame.width >= 310 && p.frame.height >= 230 {
            normalFrame = p.frame
            UserDefaults.standard.set(NSStringFromRect(normalFrame), forKey: frameDefaultsKey)
        }
    }

    private func syncUiState() {
        guard let p = panel, let wv = webView else { return }
        if !isMinimized {
            expanded = p.frame.width >= 560 || p.frame.height >= 420
        }
        let js = """
        window.__onPipResize && window.__onPipResize(\(expanded ? "true" : "false"));
        window.__onPipHostState && window.__onPipHostState({ visible: \(isShown ? "true" : "false"), minimized: \(isMinimized ? "true" : "false"), expanded: \(expanded ? "true" : "false") });
        """
        wv.evaluateJavaScript(js, completionHandler: nil)
    }

    private func syncVisibility() {
        guard let p = panel else { return }
        let wantVisible = shouldBeVisible()
        if wantVisible && !isShown {
            // Re-clamp inside Orca's window in case Orca was moved while hidden.
            let minW: CGFloat = isMinimized ? orbSize : 310
            let minH: CGFloat = isMinimized ? orbSize : 230
            let clamped = clampRect(p.frame, minW: minW, minH: minH, preferOrcaBounds: true)
            if clamped != p.frame {
                p.setFrame(clamped, display: false, animate: false)
            }
            p.orderFrontRegardless()
            isShown = true
            syncUiState()
        } else if !wantVisible && isShown {
            p.orderOut(nil)
            isShown = false
            syncUiState()
        }
    }

    private func minimizeToIcon() {
        guard let p = panel, !isMinimized else { return }
        saveNormalFrame()
        isMinimized = true
        p.becomesKeyOnlyIfNeeded = true
        p.minSize = NSSize(width: orbSize, height: orbSize)
        p.maxSize = NSSize(width: orbSize, height: orbSize)
        let target = clampRect(
            NSRect(x: normalFrame.maxX - orbSize, y: normalFrame.minY, width: orbSize, height: orbSize),
            minW: orbSize,
            minH: orbSize,
            preferOrcaBounds: true
        )
        p.contentView?.layer?.cornerRadius = 16
        p.setFrame(target, display: true, animate: true)
        syncUiState()
    }

    private func restoreFromIcon() {
        guard let p = panel, isMinimized else { return }
        isMinimized = false
        p.minSize = NSSize(width: 310, height: 230)
        p.maxSize = NSSize(width: 10000, height: 10000)
        let cur = p.frame
        let restoreW = max(310, normalFrame.width)
        let restoreH = max(230, normalFrame.height)
        let target = clampRect(
            NSRect(x: cur.maxX - restoreW, y: cur.minY, width: restoreW, height: restoreH),
            minW: 310,
            minH: 230,
            preferOrcaBounds: true
        )
        p.contentView?.layer?.cornerRadius = 14
        p.setFrame(target, display: true, animate: true)
        saveNormalFrame()
        syncUiState()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)

        let rect = loadInitialRect()
        normalFrame = rect
        let style: NSWindow.StyleMask = [
            .titled,
            .closable,
            .resizable,
            .fullSizeContentView,
            .nonactivatingPanel
        ]
        let p = PipPanel(contentRect: rect, styleMask: style, backing: .buffered, defer: false)
        p.title = "Chrome Live Stage · PiP"
        p.titleVisibility = .hidden
        p.titlebarAppearsTransparent = true
        p.standardWindowButton(.closeButton)?.isHidden = true
        p.standardWindowButton(.miniaturizeButton)?.isHidden = true
        p.standardWindowButton(.zoomButton)?.isHidden = true
        p.isFloatingPanel = true
        p.level = .floating
        p.hidesOnDeactivate = false
        p.isMovableByWindowBackground = true
        // Bind to Orca's active Space instead of floating over all Spaces
        p.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        p.minSize = NSSize(width: 310, height: 230)
        p.backgroundColor = NSColor(calibratedRed: 0.06, green: 0.07, blue: 0.10, alpha: 0.98)
        p.hasShadow = true
        p.delegate = self

        let contentController = WKUserContentController()
        contentController.add(self, name: "pipWindow")

        let config = WKWebViewConfiguration()
        config.userContentController = contentController
        config.preferences.setValue(false, forKey: "developerExtrasEnabled")

        let wv = WKWebView(frame: p.contentView!.bounds, configuration: config)
        wv.autoresizingMask = [.width, .height]
        wv.setValue(false, forKey: "drawsBackground")
        wv.navigationDelegate = self
        wv.load(URLRequest(url: targetURL))

        p.contentView?.wantsLayer = true
        p.contentView?.layer?.cornerRadius = 14
        p.contentView?.layer?.masksToBounds = true
        p.contentView?.addSubview(wv)

        self.panel = p
        self.webView = wv
        self.expanded = rect.width >= 560 || rect.height >= 420

        // Track macOS foreground app & Orca visibility so PiP ONLY appears when Orca is active and visible!
        let wsnc = NSWorkspace.shared.notificationCenter
        let refreshEvents: [NSNotification.Name] = [
            NSWorkspace.didActivateApplicationNotification,
            NSWorkspace.didDeactivateApplicationNotification,
            NSWorkspace.didHideApplicationNotification,
            NSWorkspace.didUnhideApplicationNotification,
            NSWorkspace.activeSpaceDidChangeNotification
        ]
        for name in refreshEvents {
            wsnc.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in
                    self?.syncVisibility()
                }
            }
        }
        wsnc.addObserver(forName: NSWorkspace.didTerminateApplicationNotification, object: nil, queue: .main) { [weak self] note in
            let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            Task { @MainActor in
                if let self = self, self.isOrcaApp(app) {
                    NSApp.terminate(nil)
                }
            }
        }

        // Lightweight watchdog (0.8s) to catch Orca minimize-to-Dock / unminimize transitions
        visibilityTimer = Timer.scheduledTimer(withTimeInterval: 0.8, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.syncVisibility()
            }
        }

        syncVisibility()
    }

    func windowDidMove(_ notification: Notification) {
        saveNormalFrame()
    }

    func windowDidResize(_ notification: Notification) {
        saveNormalFrame()
        syncUiState()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        syncUiState()
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "pipWindow", let cmd = message.body as? String else { return }
        if cmd == "startDrag" {
            if let event = NSApp.currentEvent {
                panel.performDrag(with: event)
            }
        } else if cmd == "minimizeToIcon" {
            minimizeToIcon()
        } else if cmd == "restoreFromIcon" {
            restoreFromIcon()
        } else if cmd == "focusForInput" {
            guard !isMinimized else { return }
            panel.becomesKeyOnlyIfNeeded = false
            panel.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: false)
        } else if cmd == "releaseFocus" {
            panel.becomesKeyOnlyIfNeeded = true
        } else if cmd == "close" {
            saveNormalFrame()
            panel.close()
        } else if cmd == "toggleExpand" {
            if isMinimized {
                restoreFromIcon()
                return
            }
            expanded.toggle()
            let cur = panel.frame
            let targetW: CGFloat = expanded ? 640 : 468
            let targetH: CGFloat = expanded ? 480 : 356
            let nextRect = clampRect(
                NSRect(x: cur.maxX - targetW, y: cur.minY, width: targetW, height: targetH),
                minW: 310,
                minH: 230,
                preferOrcaBounds: true
            )
            panel.setFrame(nextRect, display: true, animate: true)
            saveNormalFrame()
            syncUiState()
        }
    }

    func windowWillClose(_ notification: Notification) {
        visibilityTimer?.invalidate()
        saveNormalFrame()
        NSApp.terminate(nil)
    }
}

let args = CommandLine.arguments
let urlStr = args.count > 1 ? args[1] : "http://127.0.0.1:19222/pip-ui"
guard let url = URL(string: urlStr) else {
    fputs("Invalid URL: \(urlStr)\n", stderr)
    exit(1)
}

MainActor.assumeIsolated {
    let app = NSApplication.shared
    let delegate = PipDelegate(url: url)
    app.delegate = delegate
    app.run()
}
