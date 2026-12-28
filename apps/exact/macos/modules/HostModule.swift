import Foundation

final class HostModule: ExactModule {
    private static let sessions = NSHashTable<HostModule>.weakObjects()
    private static let shared: LocalHost = {
        let host = LocalHost(bundle: Bundle.main.bundleURL)
        host.changed = {
            for session in sessions.allObjects { session.context.changed("local-host") }
        }
        return host
    }()
    private var simulated = false

    required init(context: ExactModuleContext) {
        super.init(context: context)
        if !context.agent { Self.sessions.add(self) }
    }

    override func call(_ request: [String: Any]) -> [String: Any] {
        guard request["op"] as? String == "status" else { return [:] }
        if context.agent {
            return ["phase": simulated ? "running" : "idle",
                    "server": simulated ? "http://127.0.0.1:45173" : "", "register": simulated]
        }
        return Self.shared.status
    }

    override func later(_ request: [String: Any], reply: ExactReply) {
        guard let op = request["op"] as? String else { return reply.send([:]) }
        if context.agent {
            if op == "start" || op == "stop" {
                simulated = op == "start"
                context.changed("local-host")
            }
            return reply.send(["status": simulated && op == "signup" ? "registered" : "ok"])
        }
        switch op {
        case "start": Self.shared.start()
        case "stop": Self.shared.stop()
        case "signup": return Self.shared.signup(request) { reply.send(["status": $0]) }
        default: return reply.send([:])
        }
        reply.send(["status": "ok"])
    }

    override func willQuit(done: @escaping () -> Void) {
        if context.agent { return done() }
        Self.shared.quit(done)
    }

    override func destroy() {
        if context.agent { return }
        Self.sessions.remove(self)
        // EOF lets the companion finish shutting down workers even after Exact exits.
        if Self.sessions.allObjects.isEmpty { Self.shared.stop() }
    }
}

let exactModule: ExactModule.Type = HostModule.self
