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
  /// What arrives while the server counts audio as in live-voice-device.ts: 256 KB, and 128 KB/s.
  private(set) var refused = 0
  var clock: () -> Double = { 0 }
  private var budget = 256.0 * 1024
  private var budgetAt = 0.0

  init(returning: Bool) { self.returning = returning }

  func send(_ text: String) {
    let message = try! JSONSerialization.jsonObject(with: Data(text.utf8)) as! [String: Any]
    let details = ["token", "seq", "payload", "received", "ms", "lateMs"].compactMap { message[$0].map { "\($0)" } }
    budget = min(256 * 1024, budget + (clock() - budgetAt) * 128 * 1024)
    budgetAt = clock()
    if Double(text.utf8.count) > budget { refused += 1 } else { budget -= Double(text.utf8.count) }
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
    newest.clock = { [unowned self] in now }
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

// Reports a gap the caller heard, but not over a connection that is being taken back.
do {
  let call = Call.ready()
  call.link.reportGap(ms: 180, lateMs: 30)
  expect(call.newest.sent, ["gap 180 30"])
  call.newest.fail()
  call.newest.open()
  call.link.reportGap(ms: 90, lateMs: 90)
  expect(call.newest.sent, ["return t 0", "alive 0"])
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

/// A tenth of a second of quiet audio, told apart by its number.
func speech(_ number: Int) -> String {
  let name = "\(number)"
  return name + String(repeating: "/", count: 6_400 - name.count)
}

func backlog(_ numbers: ClosedRange<Int>) -> WatchCallBacklog {
  var backlog = WatchCallBacklog()
  for number in numbers { _ = backlog.keep(speech(number)) }
  return backlog
}

/// The numbers of the audio that went out, checked to be sent as those same chunks.
@MainActor
func spoken(_ socket: FakeSocket, numbered: Bool = true) -> [Int] {
  socket.sent.filter { $0.hasPrefix("audio ") }.map { message in
    let parts = message.split(separator: " ")
    let said = Int(parts.last!.prefix { $0 != "/" })!
    if numbered { expect(Int(parts[1])!, said) }
    return said
  }
}

// Sends what was said before the call was ready first, then goes on live, without the server
// refusing any of it. A server that cannot hold a call confirms nothing.
for resumable in [true, false] {
  let call = resumable ? Call.ready() : Call()
  if !resumable {
    call.newest.open()
    call.newest.receive(#"{"type":"ready","callId":"c","provider":"p"}"#)
  }
  call.link.sendBacklog(backlog(1...100))
  var said = 100
  for tenth in 1...200 {
    call.now += 0.1
    call.link.beat()
    said += 1
    call.link.sendAudio(speech(said))
    if resumable, tenth % 5 == 0 {
      let received = spoken(call.newest).last ?? 0
      call.newest.receive(#"{"type":"alive","received":\#(received)}"#)
    }
  }
  expect(spoken(call.newest, numbered: resumable), Array(1...300))
  expect(call.newest.refused, 0)
}

// Holds the backlog back while the server confirms nothing, as on a slow connection.
do {
  let call = Call.ready()
  call.link.sendBacklog(backlog(1...100))
  call.pass(1.5)
  expect(spoken(call.newest), Array(1...19))
}

// Takes a call back that broke off in the middle of the backlog.
do {
  let call = Call.ready()
  call.link.sendBacklog(backlog(1...100))
  call.link.sendAudio(speech(101))
  call.newest.receive(#"{"type":"alive","received":10}"#)
  call.newest.fail()
  call.link.sendAudio(speech(102))
  call.newest.open()
  expect(spoken(call.newest), Array(11...102))
  call.newest.receive(#"{"type":"returned","received":102}"#)
  call.link.sendAudio(speech(103))
  expect(spoken(call.newest), Array(11...103))
}

// Sends nothing more of the backlog once the caller hangs up.
do {
  let call = Call.ready()
  call.link.sendBacklog(backlog(1...100))
  let socket = call.newest
  let sent = socket.sent.count
  call.link.end()
  call.pass(2)
  expect(Array(socket.sent.dropFirst(sent)), ["end"])
}

// Gives up a call that falls half a minute behind, rather than lose words without a sign.
do {
  let call = Call.ready()
  call.link.sendBacklog(backlog(1...300))
  for number in 301...319 { call.link.sendAudio(speech(number)) }
  expect(call.events, [])
  call.link.sendAudio(speech(320))
  expect(call.events, ["lost"])
}

// Keeps half a minute and says when there is no room for more.
do {
  var full = backlog(1...300)
  expect(full.keep(speech(301)), false)
  expect(full.payloads.count, 300)
  expect(full.takeFirst(), speech(1))
  expect(full.keep(speech(301)), true)
}

// Knows another sign-in than the one the caller began to speak for.
do {
  // The iPhone switched accounts before the access came: it is for the new one.
  var known = WatchCallOwner("a")
  expect(known.matches("b"), false)
  expect(known.matches("a"), true)
  // The watch was just opened, and heard of the switch before the saved access was read.
  var unknown = WatchCallOwner(nil)
  expect(unknown.matches("b"), true)
  expect(unknown.matches("a"), false)
}
