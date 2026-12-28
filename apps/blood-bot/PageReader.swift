import AppKit
import WebKit

// The child receives only the displayed version, never credentials or a server URL.
private struct Page: Decodable {
    let title: String
    let code: String
    let images: [String: String]
    let dark: Bool
    let draft: Bool
}

private struct Template: Decodable {
    let prefix: String
    let suffix: String
    let boot: [String: String]
}

private final class Reader: NSObject, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate {
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 920, height: 720),
                          styleMask: [.titled, .closable, .resizable, .miniaturizable],
                          backing: .buffered, defer: false)
    private var loaded = false

    func open() throws {
        guard let line = readLine(), let path = Bundle.main.executableURL else { exit(1) }
        let data = Data(line.utf8)
        let page = try JSONDecoder().decode(Page.self, from: data)
        let resource = path.deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Resources/page.json")
        let template = try JSONDecoder().decode(Template.self, from: Data(contentsOf: resource))
        var boot: [String: Any] = template.boot
        boot["code"] = page.code
        boot["images"] = page.images
        boot["theme"] = page.dark ? "dark" : "light"
        if !page.draft, let input = try JSONSerialization.jsonObject(with: data) as? [String: Any] {
            boot["state"] = input["state"] as? [String: Any]
        }
        let argument = String(decoding: try JSONSerialization.data(withJSONObject: boot), as: UTF8.self)
            .replacingOccurrences(of: "<", with: "\\u003c")
        let document = (template.prefix + argument + template.suffix)
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "<", with: "&lt;")
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        let view = WKWebView(frame: window.contentView!.bounds, configuration: config)
        view.unregisterDraggedTypes()
        view.navigationDelegate = self
        view.uiDelegate = self
        window.contentView = view
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.title = (page.draft ? "Draft — " : "") + page.title
        window.subtitle = "Preview · Changes in this window aren’t saved"
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        view.loadHTMLString("""
        <!doctype html><meta charset="utf-8"><style>body{margin:0}iframe{display:block;width:100%;height:100vh;border:0}</style>
        <iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="\(document)"></iframe>
        """, baseURL: nil)
    }

    func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = action.request.url?.absoluteString
        let local = action.targetFrame?.isMainFrame == true ? url == "about:blank" : url == "about:srcdoc"
        decisionHandler(!loaded && local && action.navigationType == .other ? .allow : .cancel)
    }

    func webView(_ view: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        completionHandler(nil)
    }

    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
        loaded = true
    }

    func webView(_ view: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { exit(1) }
    func webView(_ view: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
                 withError error: Error) { exit(1) }
    func webViewWebContentProcessDidTerminate(_ view: WKWebView) { exit(1) }
    func windowWillClose(_ notification: Notification) {
        if loaded { FileHandle.standardOutput.write(Data([1])) }
        exit(0)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
private let reader = Reader()
do { try reader.open() } catch { exit(1) }
app.run()
