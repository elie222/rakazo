import Foundation
import Security

/// One companion per app, including when Settings has its own Exact session.
/// The main thread owns state. Bundle validation, pipe writes and waits stay off it.
final class LocalHost {
    private let bundle: URL
    private let writes = DispatchQueue(label: "com.rakazo.exact.host")
    private var process: Process?
    private var input: FileHandle?
    private var buffer = Data()
    private var sequence = 0
    private var pending: ((String) -> Void)?
    private var quitting: [() -> Void] = []
    private var phase = "idle"
    private var origin = ""
    private var registration = false
    private var generation = 0
    var changed: () -> Void = {}

    init(bundle: URL) { self.bundle = bundle }

    private var node: URL { bundle.appendingPathComponent("Contents/MacOS/rakazo-node") }
    private var directory: URL { bundle.appendingPathComponent("Contents/Resources/native-host") }
    private var script: URL { directory.appendingPathComponent("host.cjs") }
    private lazy var available: Bool = {
        #if arch(arm64)
        guard #available(macOS 26, *) else { return false }
        let files = [node, script, directory.appendingPathComponent("server-bundle.json"),
                     directory.appendingPathComponent("stack/.env.images.example")]
        return files.allSatisfy {
            let options = try? $0.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
            return options?.isRegularFile == true && options?.isSymbolicLink == false
        }
        #else
        return false
        #endif
    }()

    var status: [String: Any] {
        ["phase": available ? phase : "", "server": origin, "register": registration]
    }

    private static func valid(_ bundle: URL) -> Bool {
        var code: SecStaticCode?
        guard SecStaticCodeCreateWithPath(bundle as CFURL, [], &code) == errSecSuccess, let code else { return false }
        let flags = SecCSFlags(rawValue: kSecCSStrictValidate | kSecCSCheckNestedCode)
        return SecStaticCodeCheckValidity(code, flags, nil) == errSecSuccess
    }

    func start() {
        guard available, phase == "idle" || phase == "failed" else { return }
        phase = "starting"
        changed()
        generation += 1
        let id = generation
        writes.async { [bundle, weak self] in
            let valid = Self.valid(bundle)
            DispatchQueue.main.async {
                guard let self, self.generation == id, self.phase == "starting" else { return }
                if valid { self.launch() } else { self.finish(false) }
            }
        }
    }

    private func launch() {
        let child = Process(), stdin = Pipe(), stdout = Pipe()
        child.executableURL = node
        child.arguments = [script.path]
        child.currentDirectoryURL = directory
        child.environment = [:]
        child.standardInput = stdin
        child.standardOutput = stdout
        child.standardError = FileHandle.nullDevice
        child.terminationHandler = { [weak self] child in
            DispatchQueue.main.async {
                guard let self, self.process === child else { return }
                stdout.fileHandleForReading.readabilityHandler = nil
                self.finish(self.phase == "stopping" && child.terminationStatus == 0)
            }
        }
        do { try child.run() } catch { return finish(false) }
        process = child
        input = stdin.fileHandleForWriting
        _ = fcntl(stdin.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
        stdout.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil }
            DispatchQueue.main.async {
                guard let self, self.process === child, self.phase != "stopping" else { return }
                self.receive(data)
            }
        }
        send(["command": "start"])
    }

    private func send(_ command: [String: String]) {
        guard let input, let child = process else { return }
        var frame: [String: Any] = command
        sequence += 1
        frame["id"] = sequence
        guard var data = try? JSONSerialization.data(withJSONObject: frame), data.count <= 16384 else {
            return complete("failed")
        }
        data.append(10)
        let line = data
        writes.async { [weak self] in
            do { try input.write(contentsOf: line) } catch {
                DispatchQueue.main.async {
                    if self?.process === child { self?.close(false) }
                }
            }
        }
    }

    static func localOrigin(_ value: String) -> Bool {
        let prefix = "http://127.0.0.1:"
        guard value.hasPrefix(prefix), let port = UInt16(value.dropFirst(prefix.count)) else { return false }
        return port >= 1024 && value == prefix + String(port)
    }

    private func receive(_ data: Data) {
        guard !data.isEmpty, data.count + buffer.count <= 1024 else { return close(false) }
        buffer.append(data)
        guard buffer.contains(10) else { return }
        defer { buffer.removeAll() }
        guard let row = try? JSONSerialization.jsonObject(with: buffer) as? [String: Any],
              row["id"] as? Int == sequence, let result = row["status"] as? String else { return close(false) }
        if phase == "starting", result == "ready", let url = row["origin"] as? String,
           Self.localOrigin(url), let open = row["registrationOpen"] as? Bool {
            phase = "running"
            origin = url
            registration = open
            changed()
        } else if phase == "running", pending != nil {
            complete(["registered", "verify-email"].contains(result) ? result : "failed")
        } else { close(false) }
    }

    func signup(_ request: [String: Any], done: @escaping (String) -> Void) {
        guard phase == "running", registration, pending == nil, request["server"] as? String == origin,
              let name = request["name"] as? String, let email = request["email"] as? String,
              let password = request["password"] as? String else { return done("failed") }
        pending = done
        send(["command": "signup", "name": name, "email": email, "password": password])
    }

    private func complete(_ result: String) {
        let reply = pending
        pending = nil
        reply?(result)
    }

    func stop() { close(true) }

    private func close(_ requested: Bool) {
        guard let input else {
            if process == nil { finish(requested) }
            return
        }
        self.input = nil
        phase = requested ? "stopping" : "closing"
        origin = ""
        registration = false
        complete("failed")
        changed()
        // EOF is the companion's cancellation signal, including during installation.
        writes.async { try? input.close() }
    }

    private func finish(_ clean: Bool) {
        input = nil
        process = nil
        buffer.removeAll()
        phase = clean ? "idle" : "failed"
        registration = false
        origin = ""
        complete("failed")
        changed()
        let callbacks = quitting
        quitting.removeAll()
        for done in callbacks { done() }
    }

    func quit(_ done: @escaping () -> Void) {
        quitting.append(done)
        stop()
    }
}
