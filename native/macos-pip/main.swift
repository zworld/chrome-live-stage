import Cocoa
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
    private let frameDefaultsKey = "com.orca.chromeLiveStage.pipFrameV1"

    init(url: URL) {
        self.targetURL = url
        super.init()
    }

    private func clampRectToVisibleScreen(_ rect: NSRect) -> NSRect {
        let screens = NSScreen.screens
        let chosenScreen = screens.max { a, b in
            let ia = a.visibleFrame.intersection(rect)
            let ib = b.visibleFrame.intersection(rect)
            return (ia.width * ia.height) < (ib.width * ib.height)
        } ?? NSScreen.main

        let vf = chosenScreen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let w = min(max(310, rect.width), max(310, vf.width - 24))
        let h = min(max(230, rect.height), max(230, vf.height - 24))
        let x = max(vf.minX + 12, min(rect.origin.x, vf.maxX - w - 12))
        let y = max(vf.minY + 12, min(rect.origin.y, vf.maxY - h - 12))
        return NSRect(x: x, y: y, width: w, height: h)
    }

    private func loadInitialRect() -> NSRect {
        let screenFrame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        if let saved = UserDefaults.standard.string(forKey: frameDefaultsKey) {
            let r = NSRectFromString(saved)
            if r.width >= 310 && r.height >= 230 {
                return clampRectToVisibleScreen(r)
            }
        }
        let width: CGFloat = 468
        let height: CGFloat = 356
        let origin = NSPoint(
            x: screenFrame.maxX - width - 24,
            y: screenFrame.minY + 28
        )
        return NSRect(origin: origin, size: NSSize(width: width, height: height))
    }

    private func saveFrame() {
        guard let p = panel else { return }
        UserDefaults.standard.set(NSStringFromRect(p.frame), forKey: frameDefaultsKey)
    }

    private func syncExpandUi() {
        guard let p = panel, let wv = webView else { return }
        expanded = p.frame.width >= 560 || p.frame.height >= 420
        wv.evaluateJavaScript("window.__onPipResize && window.__onPipResize(\(expanded ? "true" : "false"))", completionHandler: nil)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)

        let rect = loadInitialRect()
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
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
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
        p.orderFrontRegardless()
    }

    func windowDidMove(_ notification: Notification) {
        saveFrame()
    }

    func windowDidResize(_ notification: Notification) {
        saveFrame()
        syncExpandUi()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        syncExpandUi()
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "pipWindow", let cmd = message.body as? String else { return }
        if cmd == "startDrag" {
            if let event = NSApp.currentEvent {
                panel.performDrag(with: event)
            }
        } else if cmd == "focusForInput" {
            // Allow reliable Chinese IME / keyboard input when user explicitly enters Takeover mode.
            panel.becomesKeyOnlyIfNeeded = false
            panel.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: false)
        } else if cmd == "releaseFocus" {
            panel.becomesKeyOnlyIfNeeded = true
        } else if cmd == "close" {
            saveFrame()
            panel.close()
        } else if cmd == "toggleExpand" {
            expanded.toggle()
            let cur = panel.frame
            let targetW: CGFloat = expanded ? 640 : 468
            let targetH: CGFloat = expanded ? 480 : 356
            let nextRect = clampRectToVisibleScreen(
                NSRect(x: cur.maxX - targetW, y: cur.minY, width: targetW, height: targetH)
            )
            panel.setFrame(nextRect, display: true, animate: true)
            saveFrame()
            syncExpandUi()
        }
    }

    func windowWillClose(_ notification: Notification) {
        saveFrame()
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
