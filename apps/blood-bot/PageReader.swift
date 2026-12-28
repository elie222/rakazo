import AppKit
import WebKit

// The child receives page content and scoped list results, never credentials or a server URL.
private struct Page: Decodable {
    let title: String
    let code: String
    let images: [String: String]
    let dark: Bool
    let draft: Bool
    let lists: Bool
}

private struct ChartTemplate: Decodable {
    let light: String
    let dark: String
    let suffix: String
}

private struct Template: Decodable {
    let prefix: String
    let suffix: String
    let boot: [String: String]
    let lists: String
}

private final class Reader: NSObject, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate {
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 920, height: 720),
                          styleMask: [.titled, .closable, .resizable, .miniaturizable],
                          backing: .buffered, defer: false)
    private let lists = PageLists()
    private var loaded = false

    private func argument(_ boot: [String: Any]) throws -> String {
        return String(decoding: try JSONSerialization.data(withJSONObject: boot), as: UTF8.self)
            .replacingOccurrences(of: "<", with: "\\u003c")
    }

    func open() throws {
        guard let line = readLine(), let path = Bundle.main.executableURL else { exit(1) }
        let data = Data(line.utf8)
        let resources = path.deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Resources")
        guard let input = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { exit(1) }
        let html: String
        let listScript: String?
        if let chart = input["chart"] as? [String: Any] {
            guard let spec = chart["spec"] as? [String: Any], let rows = chart["data"] as? [Any] else { exit(1) }
            let template = try JSONDecoder().decode(ChartTemplate.self,
                from: Data(contentsOf: resources.appendingPathComponent("chart.json")))
            let dark = input["dark"] as? Bool == true
            html = (dark ? template.dark : template.light) + (try argument(["spec": spec, "data": rows])) + template.suffix
            listScript = nil
            window.title = chart["name"] as? String ?? "Chart"
            window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        } else {
            let page = try JSONDecoder().decode(Page.self, from: data)
            let resource = resources.appendingPathComponent("page.json")
            let template = try JSONDecoder().decode(Template.self, from: Data(contentsOf: resource))
            var boot: [String: Any] = template.boot
            boot["code"] = page.code
            boot["images"] = page.images
            boot["theme"] = page.dark ? "dark" : "light"
            if !page.draft {
                boot["state"] = input["state"] as? [String: Any]
            }
            let live = page.lists && !page.draft
            let prefix = live ? template.prefix : template.prefix.replacingOccurrences(of: "<html data-lists>", with: "<html>")
            html = prefix + (try argument(boot)) + template.suffix
            listScript = live ? template.lists : nil
            window.title = (page.draft ? "Draft — " : "") + page.title
            window.subtitle = live ? "Only confirmed list changes are saved" : "Preview · Changes in this window aren’t saved"
        }
        let document = html
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "<", with: "&lt;")
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        if let listScript { lists.install(listScript, in: config) }
        let view = WKWebView(frame: window.contentView!.bounds, configuration: config)
        view.unregisterDraggedTypes()
        view.navigationDelegate = self
        view.uiDelegate = self
        window.contentView = view
        window.isReleasedWhenClosed = false
        window.delegate = self
        if listScript != nil { lists.listen(view) }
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
        if loaded { FileHandle.standardOutput.write(Data("{\"closed\":true}\n".utf8)) }
        exit(0)
    }
}

@main
private struct PageReaderApp {
    @MainActor static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        let reader = Reader()
        do { try reader.open() } catch { exit(1) }
        withExtendedLifetime(reader) { app.run() }
    }
}
