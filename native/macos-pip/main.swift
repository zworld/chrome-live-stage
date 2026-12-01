import Cocoa
import WebKit

final class PipPanel: NSPanel {
    // Never auto-close the floating PiP window when pressing Escape.
    override func cancelOperation(_ sender: Any?) {}
}

@MainActor
final class PipDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler {
    var panel: PipPanel!
    let targetURL: URL
    var expanded = false

    init(url: URL) {
        self.targetURL = url
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)

        let screenFrame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let width: CGFloat = 468
        let height: CGFloat = 356
        let origin = NSPoint(
            x: screenFrame.maxX - width - 24,
            y: screenFrame.minY + 28
        )
        let rect = NSRect(origin: origin, size: NSSize(width: width, height: height))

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
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")

        let webView = WKWebView(frame: p.contentView!.bounds, configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.setValue(false, forKey: "drawsBackground")
        webView.load(URLRequest(url: targetURL))

        p.contentView?.wantsLayer = true
        p.contentView?.layer?.cornerRadius = 14
        p.contentView?.layer?.masksToBounds = true
        p.contentView?.addSubview(webView)

        self.panel = p
        p.orderFrontRegardless()
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "pipWindow", let cmd = message.body as? String else { return }
        if cmd == "startDrag" {
            if let event = NSApp.currentEvent {
                panel.performDrag(with: event)
            }
        } else if cmd == "close" {
            panel.close()
        } else if cmd == "toggleExpand" {
            expanded.toggle()
            let cur = panel.frame
            let targetW: CGFloat = expanded ? 640 : 468
            let targetH: CGFloat = expanded ? 480 : 356
            let screenFrame = panel.screen?.visibleFrame ?? NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
            var nextX = cur.maxX - targetW
            var nextY = cur.minY
            nextX = max(screenFrame.minX + 12, min(nextX, screenFrame.maxX - targetW - 12))
            nextY = max(screenFrame.minY + 12, min(nextY, screenFrame.maxY - targetH - 12))
            panel.setFrame(NSRect(x: nextX, y: nextY, width: targetW, height: targetH), display: true, animate: true)
        }
    }

    func windowWillClose(_ notification: Notification) {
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
