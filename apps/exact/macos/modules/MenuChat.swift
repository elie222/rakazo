import AppKit

/// Only the main window owns the private pipe. Settings can change device preferences.
final class MenuChat {
    private let bundle: URL
    private let agent: Bool
    private let writes = DispatchQueue(label: "com.rakazo.exact.menu-chat")
    private var process: Process?
    private var input: FileHandle?
    private var buffer = Data()
    private var scope: [String: String] = [:]
    private var generation = 0
    private var focused = false
    private var failed = false
    private var ticket = ""
    private var bot = ""
    private var enabled: Bool
    private var previews: Bool
    var changed: () -> Void = {}
    var reveal: () -> Void = {}

    init(bundle: URL, agent: Bool = false) {
        self.bundle = bundle
        self.agent = agent
        enabled = agent || !UserDefaults.standard.bool(forKey: "menuChatDisabled")
        previews = !agent && UserDefaults.standard.bool(forKey: "menuChatPreviews")
    }

    private var node: URL { bundle.appendingPathComponent("Contents/MacOS/rakazo-node") }
    private var script: URL { bundle.appendingPathComponent("Contents/Resources/menu-chat.cjs") }
    private lazy var available: Bool = {
        if agent { return true }
        #if arch(arm64)
        guard #available(macOS 26, *) else { return false }
        let helper = bundle.appendingPathComponent("Contents/MacOS/rakazo-menu-chat")
        return [node, script, helper].allSatisfy {
            let options = try? $0.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
            return options?.isRegularFile == true && options?.isSymbolicLink == false
        }
        #else
        return false
        #endif
    }()

    var preferences: [String: Any] {
        ["available": available, "enabled": enabled, "previews": previews, "failed": failed]
    }

    func configure(_ request: [String: Any]) {
        guard let on = request["enabled"] as? Bool, let preview = request["previews"] as? Bool else { return }
        stop()
        enabled = on
        previews = preview
        if !agent {
            UserDefaults.standard.set(!enabled, forKey: "menuChatDisabled")
            UserDefaults.standard.set(previews, forKey: "menuChatPreviews")
        }
        changed()
    }

    func sync(_ request: [String: Any]) -> [String: Any] {
        let focus = request["focused"] as? Bool == true
        defer { focused = focus }
        guard available, enabled, let next = request["scope"] as? [String: String],
              ["origin", "token", "spaceId", "userId"].allSatisfy({ next[$0]?.isEmpty == false }) else {
            if !scope.isEmpty { stop() }
            return [:]
        }
        if next != scope {
            stop()
            scope = next
            if !agent {
                let id = generation
                writes.async { [bundle, weak self] in
                    let valid = LocalHost.valid(bundle)
                    DispatchQueue.main.async {
                        guard let self, self.generation == id else { return }
                        if valid { self.launch() } else { self.fail() }
                    }
                }
            }
        } else if focus && !focused {
            send(["type": "refresh"])
        }
        return ["ticket": ticket, "bot": bot]
    }

    private func launch() {
        let child = Process(), stdin = Pipe(), stdout = Pipe()
        child.executableURL = node
        child.arguments = [script.path]
        child.currentDirectoryURL = script.deletingLastPathComponent()
        child.environment = [:]
        child.standardInput = stdin
        child.standardOutput = stdout
        child.standardError = FileHandle.nullDevice
        child.terminationHandler = { [weak self] child in
            DispatchQueue.main.async {
                stdout.fileHandleForReading.readabilityHandler = nil
                guard let self, self.process === child else { return }
                self.fail()
            }
        }
        do { try child.run() } catch { return fail() }
        process = child
        input = stdin.fileHandleForWriting
        _ = fcntl(stdin.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
        stdout.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil }
            DispatchQueue.main.async {
                guard let self, self.process === child else { return }
                self.receive(data)
            }
        }
        var start: [String: Any] = scope
        start["type"] = "start"
        start["previews"] = previews
        start["locale"] = Locale.preferredLanguages.first
        send(start)
    }

    private func send(_ frame: [String: Any]) {
        guard let input, let child = process else { return }
        guard var bytes = try? JSONSerialization.data(withJSONObject: frame) else { return fail() }
        bytes.append(10)
        let data = bytes
        writes.async { [weak self] in
            do { try input.write(contentsOf: data) } catch {
                DispatchQueue.main.async {
                    guard let self, self.process === child else { return }
                    self.fail()
                }
            }
        }
    }

    private func receive(_ data: Data) {
        buffer.append(data)
        while let end = buffer.firstIndex(of: 10) {
            let frame = buffer[..<end]
            buffer.removeSubrange(...end)
            guard let event = try? JSONSerialization.jsonObject(with: frame) as? [String: String] else { return fail() }
            if event["type"] == "ready" { continue }
            guard event["type"] == "open", let id = event["botId"], !id.isEmpty else { return fail() }
            bot = id
            ticket = UUID().uuidString
            reveal()
            changed()
        }
        if buffer.count > 16384 { fail() }
    }

    private func fail() {
        // An invalidation reads the same scope again. Wait for explicit retry or a new session.
        let previous = scope
        stop()
        scope = previous
        failed = true
        changed()
    }

    func stop() {
        generation += 1
        scope = [:]
        ticket = ""
        bot = ""
        failed = false
        buffer.removeAll()
        let child = process
        process = nil
        if child?.isRunning == true { child?.terminate() }
        if let input { writes.async { try? input.close() } }
        input = nil
    }
}
