import AppKit

final class HostModule: ExactModule {
    private static let sessions = NSHashTable<HostModule>.weakObjects()
    private static let shared: LocalHost = {
        let host = LocalHost(bundle: Bundle.main.bundleURL)
        host.changed = {
            for session in sessions.allObjects { session.context.changed("local-host") }
        }
        return host
    }()
    private static var desktop: PointAsk?
    private lazy var point: PointAsk = {
        if context.agent {
            let fixture = PointAsk(agent: true)
            fixture.changed = { [weak self] in self?.context.changed("point-ask") }
            return fixture
        }
        if let existing = Self.desktop { return existing }
        let entry = PointAsk(agent: false)
        entry.changed = {
            for session in HostModule.sessions.allObjects { session.context.changed("point-ask") }
        }
        Self.desktop = entry
        return entry
    }()
    private static let menu: MenuChat = {
        let chat = MenuChat(bundle: Bundle.main.bundleURL)
        chat.changed = {
            for session in HostModule.sessions.allObjects { session.context.changed("menu-chat") }
        }
        return chat
    }()
    private lazy var chat = context.agent ? MenuChat(bundle: Bundle.main.bundleURL, agent: true) : Self.menu
    private weak var mainWindow: NSWindow?
    private var ownsMenu = false

    override func window(_ window: ExactWindow) { mainWindow = window.window }

    private var simulated = false

    required init(context: ExactModuleContext) {
        super.init(context: context)
        if !context.agent { Self.sessions.add(self) }
    }

    override func call(_ request: [String: Any]) -> [String: Any] {
        if request["op"] as? String == "menu-preferences" { return chat.preferences }
        if request["op"] as? String == "menu-sync" {
            ownsMenu = true
            chat.reveal = { [weak self] in
                NSApp.activate()
                self?.mainWindow?.makeKeyAndOrderFront(nil)
            }
            return chat.sync(request)
        }
        if request["op"] as? String == "point-status" { return point.status() }
        guard request["op"] as? String == "status" else { return [:] }
        if context.agent {
            return ["phase": simulated ? "running" : "idle",
                    "server": simulated ? "http://127.0.0.1:45173" : "", "register": simulated]
        }
        return Self.shared.status
    }

    override func later(_ request: [String: Any], reply: ExactReply) {
        guard let op = request["op"] as? String else { return reply.send([:]) }
        if op == "menu-configure" {
            chat.configure(request)
            return reply.send([:])
        }
        if op == "point-configure" { return reply.send(["saved": point.configure(request)]) }
        if op == "point-pick" { return point.pick(request, context: context, reply: reply) }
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
        Self.menu.stop()
        Self.shared.quit(done)
    }

    override func destroy() {
        if context.agent { return }
        if ownsMenu { chat.stop() }
        Self.sessions.remove(self)
        if Self.sessions.allObjects.isEmpty {
            Self.desktop?.destroy()
            Self.desktop = nil
            // EOF lets the companion finish shutting down workers even after Exact exits.
            Self.shared.stop()
        }
    }
}

let exactModule: ExactModule.Type = HostModule.self
