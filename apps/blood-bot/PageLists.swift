import AppKit
import WebKit

// Only the signed list adapter runs in this world. No handler is installed in the
// page's world, and a frame cannot choose an RPC, server, page or session.
final class PageLists: NSObject, WKScriptMessageHandlerWithReply {
    private typealias Reply = (Any?, String?) -> Void
    private var replies: [Int: Reply] = [:]
    private var serial = 0
    private let writer = DispatchQueue(label: "page-list-writer")

    func install(_ adapter: String, in config: WKWebViewConfiguration) {
        let controller = config.userContentController
        controller.addScriptMessageHandler(self, contentWorld: .defaultClient, name: "lists")
        controller.addUserScript(WKUserScript(source: adapter, injectionTime: .atDocumentStart,
                                              forMainFrameOnly: true, in: .defaultClient))
    }

    func listen(_ view: WKWebView) {
        DispatchQueue.global().async {
            while let line = readLine() {
                DispatchQueue.main.async { self.receive(line, view: view) }
            }
            exit(0)
        }
    }

    private func receive(_ line: String, view: WKWebView) {
        guard let data = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else { return }
        if data["changed"] as? Bool == true {
            view.evaluateJavaScript("window.listsChanged?.()", in: nil, in: .defaultClient, completionHandler: nil)
            return
        }
        guard let id = data["id"] as? Int, let reply = replies.removeValue(forKey: id) else { return }
        guard let result = data["result"] as? [String: Any],
              let bytes = try? JSONSerialization.data(withJSONObject: result) else {
            reply(nil, "List unavailable")
            return
        }
        reply(String(decoding: bytes, as: UTF8.self), nil)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, let window = message.webView?.window,
              replies.count < 24, let body = message.body as? String, body.utf8.count <= 65536,
              let data = try? JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any],
              let input = data["input"] as? [String: Any], input["pageId"] == nil,
              let source = input["sourceId"] as? String, !source.isEmpty else {
            replyHandler(nil, "Invalid request")
            return
        }
        guard let change = input["change"] else {
            submit(input, reply: replyHandler)
            return
        }
        let actions = ["create": "Add record", "update": "Update record",
                       "delete": "Delete record", "restore": "Restore record"]
        guard window.isKeyWindow, window.attachedSheet == nil,
              let kind = (change as? [String: Any])?["kind"] as? String, let action = actions[kind],
              let summary = data["summary"] as? String, !summary.isEmpty, summary.utf16.count <= 480,
              summary.split(separator: "\n").count <= 10 else {
            replyHandler(nil, "Review this change in the browser")
            return
        }
        let alert = NSAlert()
        alert.messageText = "\(action)?"
        alert.informativeText = summary
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: action)
        alert.beginSheetModal(for: window) { result in
            guard result == .alertSecondButtonReturn else {
                replyHandler(nil, "Cancelled")
                return
            }
            self.submit(input, reply: replyHandler)
        }
    }

    private func submit(_ input: [String: Any], reply: @escaping Reply) {
        serial += 1
        guard var bytes = try? JSONSerialization.data(withJSONObject: ["id": serial, "input": input]),
              bytes.count < 131072 else {
            reply(nil, "Invalid request")
            return
        }
        replies[serial] = reply
        bytes.append(10)
        let line = bytes
        writer.async { FileHandle.standardOutput.write(line) }
    }
}
