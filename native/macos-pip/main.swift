import Cocoa
import WebKit

final class PipPanel: NSPanel {
    // Never auto-close the floating PiP window when pressing Escape.
    override func cancelOperation(_ sender: Any?) {}
}

@MainActor
final class PipDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    var panel: PipPanel!
    let targetURL: URL

    init(url: URL) {
        self.targetURL = url
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)

        let screenFrame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let width: CGFloat = 460
        let height: CGFloat = 330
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
        p.isFloatingPanel = true
        p.level = .floating
        p.hidesOnDeactivate = false
        p.isMovableByWindowBackground = true
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        p.minSize = NSSize(width: 280, height: 210)
        p.backgroundColor = NSColor(calibratedRed: 0.07, green: 0.08, blue: 0.10, alpha: 0.98)
        p.hasShadow = true
        p.delegate = self

        let config = WKWebViewConfiguration()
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
