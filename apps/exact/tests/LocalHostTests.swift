import Foundation

@main enum LocalHostTests {
    static func main() {
        let host = LocalHost(bundle: Bundle.main.bundleURL)
        let test = CommandLine.arguments.last
        if test == "menu" || test == "menu-tampered" {
            checkMenu(tampered: test == "menu-tampered")
            dispatchMain()
        }
        var step = 0
        let credentials: [String: String] = ["server": "http://127.0.0.1:45173",
            "name": "Demo", "email": "demo@example.test", "password": "fixture-only"]
        host.changed = {
            let phase = host.status["phase"] as? String
            if test == "tampered" && phase == "failed" {
                print("Modified resources refused")
                exit(0)
            }
            if phase == "running" {
                precondition(test != "tampered" && host.status["server"] as? String == credentials["server"])
                if step == 0 {
                    step = 1
                    var wrong = credentials
                    wrong["server"] = "https://example.test"
                    host.signup(wrong) { result in precondition(result == "failed") }
                    host.signup(credentials) { result in
                        precondition(result == "registered")
                        host.stop()
                    }
                } else {
                    host.quit {
                        precondition(host.status["phase"] as? String == "idle")
                        print("Private signup, stop, restart and quit passed")
                        exit(0)
                    }
                }
            } else if phase == "idle" && step == 1 {
                step = 2
                DispatchQueue.main.async { host.start() }
            }
        }
        for url in ["https://example.test", "http://127.0.0.1:0", "http://127.0.0.1:65536",
                    "http://127.0.0.1:045173", "http://127.0.0.1:45173/"] {
            precondition(!LocalHost.localOrigin(url))
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 15) { exit(1) }
        host.start()
        dispatchMain()
    }

    static func checkMenu(tampered: Bool) {
        let chat = MenuChat(bundle: Bundle.main.bundleURL)
        func sync(_ space: String) -> [String: Any] {
            chat.sync(["scope": ["origin": "https://example.test", "userId": "fixture",
                                  "token": "fixture-only", "spaceId": space]])
        }
        var space = "first"
        chat.changed = {
            if chat.preferences["failed"] as? Bool == true {
                precondition(tampered)
                print("Modified menu resources refused")
                exit(0)
            }
            let opened = sync(space)
            precondition(!tampered && opened["bot"] as? String == space)
            if space == "first" {
                space = "second"
                precondition(sync(space)["ticket"] as? String == "")
            } else {
                precondition(chat.sync([:]).isEmpty)
                print("Menu chat session, Space rotation and sign-out passed")
                exit(0)
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 15) { exit(1) }
        _ = sync(space)
    }
}
