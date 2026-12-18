import Foundation

// Run by plugins/watch-call-link.test.js. The cases follow live-voice-link.test.ts in packages/core.

@MainActor
final class FakeSocket: WatchCallSocket {
  var onOpen: (() -> Void)?
  var onText: ((String) -> Void)?
  var onClose: ((Int?) -> Void)?
  var isOpen = false
  var unsentBytes = 0
  var closedWith: Int?
  let returning: Bool
  private(set) var sent: [String] = []

  init(returning: Bool) { self.returning = returning }

  func send(_ text: String) {
    let message = try! JSONSerialization.jsonObject(with: Data(text.utf8)) as! [String: Any]
    let details = ["token", "seq", "payload", "received"].compactMap { message[$0].map { "\($0)" } }
    sent.append(([message["type"] as! String] + details).joined(separator: " "))
  }
  func close(code: Int) {
    isOpen = false
    closedWith = code
  }
  func open() {
    isOpen = true
    onOpen?()
  }
  /// The network drops the connection, or the server refuses it with a status.
  func fail(status: Int? = nil) {
    isOpen = false
    onClose?(status)
  }
  func receive(_ json: String) { onText?(json) }
}

@MainActor
final class Call: WatchCallLinkHost {
  var now = 100.0
  var sockets: [FakeSocket] = []
  var events: [String] = []
  private(set) var link: WatchCallLink!
  var newest: FakeSocket { sockets.last! }

  init() {
    link = WatchCallLink(host: self, now: { [unowned self] in now })
    link.start()
  }

  static func ready() -> Call {
    let call = Call()
    call.newest.open()
    call.newest.receive(#"{"type":"ready","callId":"c","provider":"p","resume":{"token":"t","holdMs":30000}}"#)
    call.events = []
    return call
  }

  func pass(_ seconds: Double, alive: Bool = false) {
    for beat in 1...Int(seconds * 4) {
      now += 0.25
      link.beat()
      if alive, beat % 2 == 0 { newest.receive(#"{"type":"alive","received":0}"#) }
    }
  }

  func linkOpens(returning: Bool) -> WatchCallSocket {
    sockets.append(FakeSocket(returning: returning))
    return newest
  }
  func linkReceived(_ message: WatchCallLink.Message) { events.append(message.type) }
  func linkWentAway() { events.append("away") }
  func linkCameBack() { events.append("back") }
  func linkLost(status: Int?) { events.append(status.map { "lost \($0)" } ?? "lost") }
}

@MainActor
func expect<T: Equatable>(_ actual: T, _ expected: T, line: Int = #line) {
  guard actual != expected else { return }
  FileHandle.standardError.write(Data("main.swift:\(line): expected \(expected), got \(actual)\n".utf8))
  exit(1)
}

// Takes the call back where it broke off, with the audio the server never got.
do {
  let call = Call.ready()
  call.newest.receive(#"{"type":"audio","payload":"bot","seq":7}"#)
  for payload in ["a", "b", "c"] { call.link.sendAudio(payload) }
  call.newest.receive(#"{"type":"alive","received":2}"#)
  call.newest.fail()
  call.link.sendAudio("d")
  expect(call.events, ["audio", "away"])
  let back = call.newest
  expect(back.returning, true)
  back.open()
  call.link.sendAudio("e")
  expect(back.sent, ["return t 7", "audio 3 c", "audio 4 d", "alive 7", "audio 5 e"])
  back.receive(#"{"type":"returned","received":3}"#)
  expect(call.events.last, "back")
  // Another break in a row sends only what is still missing.
  back.fail()
  call.newest.open()
  expect(call.newest.sent, ["return t 7", "audio 4 d", "audio 5 e", "alive 7"])
}

// Notices a silent connection in two seconds, and no sooner on a slow one.
do {
  let call = Call.ready()
  for _ in 1...5 {
    call.pass(1.75)
    call.newest.receive(#"{"type":"alive","received":0}"#)
  }
  expect(call.events, [])
  call.pass(2.25)
  expect(call.events, ["away"])
  // Any other code would end the call.
  expect(call.sockets[0].closedWith, 4000)
}

// Does not blame the connection when the watch itself stood still.
do {
  let call = Call.ready()
  call.pass(1, alive: true)
  call.now += 20
  call.link.beat()
  call.pass(1, alive: true)
  expect(call.events, [])
}

// Keeps trying until the server stops waiting, then gives up.
do {
  let call = Call.ready()
  call.newest.fail()
  call.pass(29)
  expect(call.events, ["away"])
  expect(call.sockets.count > 6, true)
  call.pass(1.5)
  expect(call.events, ["away", "lost"])
  let tried = call.sockets.count
  call.pass(10)
  expect(call.sockets.count, tried)
}

// Stops when the server says that the call is over.
do {
  let call = Call.ready()
  call.newest.fail()
  call.newest.open()
  call.newest.receive(#"{"type":"closed","error":"gone"}"#)
  call.pass(5)
  expect(call.events, ["away", "closed"])
}

// Ends with its connection, and not before, against a server that cannot hold the call.
do {
  let call = Call()
  call.newest.open()
  call.newest.receive(#"{"type":"ready","callId":"c","provider":"p"}"#)
  call.link.sendAudio("a")
  call.pass(30)
  expect(call.events, ["ready"])
  expect(call.newest.sent, ["audio a"])
  call.newest.fail()
  expect(call.events, ["ready", "lost"])
  expect(call.sockets.count, 1)
}

// Tries the first connection again while the network is not there yet, for a limited time.
do {
  let call = Call()
  call.newest.fail()
  call.pass(1)
  expect(call.sockets.map(\.returning), [false, false])
  expect(call.events, [])
  call.pass(20)
  expect(call.events, ["lost"])
}

// A refusal is an answer, so it is passed on at once.
do {
  let call = Call()
  call.newest.fail(status: 401)
  call.pass(5)
  expect(call.events, ["lost 401"])
  expect(call.sockets.count, 1)
}
