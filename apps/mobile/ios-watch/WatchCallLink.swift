import Foundation

/// The part of a WebSocket the link needs, so it can be tested without one.
@MainActor
protocol WatchCallSocket: AnyObject {
  var onOpen: (() -> Void)? { get set }
  var onText: ((String) -> Void)? { get set }
  /// The connection is gone; `status` is the answer of a server that refused to open it.
  var onClose: ((_ status: Int?) -> Void)? { get set }
  var isOpen: Bool { get }
  var unsentBytes: Int { get }
  func send(_ text: String)
  func close(code: Int)
}

@MainActor
protocol WatchCallLinkHost: AnyObject {
  func linkOpens(returning: Bool) -> WatchCallSocket
  func linkReceived(_ message: WatchCallLink.Message)
  /// The connection is gone and the link is getting the call back.
  func linkWentAway()
  func linkCameBack()
  /// The connection is gone for good; not called after a `closed` message or `end`.
  func linkLost(status: Int?)
}

/// What the caller said and the server cannot take yet, oldest first. It is kept in memory only,
/// and only so much of it: half a minute.
struct WatchCallBacklog {
  /// Base64 of mono PCM16 at 24 kHz.
  static let maxBytes = 30 * 64_000

  private(set) var payloads: [String] = []
  private var bytes = 0

  /// False when there is no room for it.
  mutating func keep(_ payload: String) -> Bool {
    guard bytes + payload.utf8.count <= Self.maxBytes else { return false }
    payloads.append(payload)
    bytes += payload.utf8.count
    return true
  }

  mutating func takeFirst() -> String {
    let payload = payloads.removeFirst()
    bytes -= payload.utf8.count
    return payload
  }
}

/// The sign-in a call is for: the first one it learns of. The caller speaks before the call has its
/// access, and what they say for one sign-in must not reach another.
struct WatchCallOwner {
  private var identity: String?

  /// `identity` is what the iPhone last said, if it has said anything yet.
  init(_ identity: String?) { self.identity = identity }

  /// False when the call is for another sign-in.
  mutating func matches(_ identity: String) -> Bool {
    if self.identity == nil { self.identity = identity }
    return self.identity == identity
  }
}

/// The watch's end of a live call: `LiveVoiceLink` of packages/core/src/calls/live-voice-link.ts
/// in Swift, with the messages of packages/contracts/src/models/voice-live.ts. Change them together.
///
/// Unlike there, the first connection is tried again too: a watch that was just raised is often
/// still joining the network. And the caller speaks before the call is ready, which `sendBacklog` makes up
/// for: a tap on the watch face leaves no time to look at the screen, as a call on the phone does.
@MainActor
final class WatchCallLink {
  struct Message: Decodable {
    struct Resume: Decodable {
      let token: String
      let holdMs: Double
    }
    let type: String
    var seq: Int?
    var payload: String?
    var pauseMs: Double?
    var phase: String?
    var received: Int?
    var error: String?
    var resume: Resume?
  }

  private struct Outgoing: Encodable {
    let type: String
    var seq: Int?
    var payload: String?
    var token: String?
    var received: Int?
    var ms: Int?
    var lateMs: Int?
  }

  private struct Chunk {
    let seq: Int
    let payload: String
  }

  private static let beatEvery = 0.25
  private static let aliveEvery = 0.5
  private static let silentLimit = 2.0
  /// A watch that stood still this long cannot tell how the connection is.
  private static let stalled = 1.0
  private static let retryEvery = 1.0
  private static let firstAttempt = 2.0
  private static let longestAttempt = 5.0
  private static let startLimit = 20.0
  private static let maxUnsentBytes = 256 * 1024
  private static let lostCode = 4_000
  /// The server drops audio beyond 256 KB at once and 128 KB/s, so a backlog stays below that,
  /// counting what the connection may hold up and deliver together.
  private static let backlogBurst = 240.0 * 1024
  private static let backlogPerSecond = 120.0 * 1024
  private static let maxBacklogInFlight = 120 * 1024
  /// The JSON around a payload.
  private static let envelopeBytes = 64

  private weak var host: WatchCallLinkHost?
  private let now: () -> Double
  private var ticker: Task<Void, Never>?
  private var socket: WatchCallSocket?
  private var over = false
  private var opened = false
  private var ready = false
  private var resume: Message.Resume?
  private var away = false
  private let startedAt: Double
  private var heardAt: Double
  private var aliveAt = -Double.infinity
  private var beatAt: Double
  private var attempts = 0
  private var attemptAt = -Double.infinity
  /// The last numbered message that arrived, and the last audio chunk that was numbered.
  private var received = 0
  private var sent = 0
  private var unconfirmed: [Chunk] = []
  private var unsentLimit = maxUnsentBytes
  /// Goes out before anything newer, as fast as the server takes it.
  private var backlog = WatchCallBacklog()
  private var backlogAllowance = backlogBurst
  private var backlogAt = 0.0

  /// `now` goes on while the watch sleeps, so a call the server gave up on is not kept.
  init(host: WatchCallLinkHost, now: @escaping () -> Double = WatchCallLink.clock) {
    self.host = host
    self.now = now
    startedAt = now()
    heardAt = startedAt
    beatAt = startedAt
  }

  nonisolated static func clock() -> Double {
    Double(clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)) / 1_000_000_000
  }

  func start() {
    tryToConnect()
    ticker = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(Self.beatEvery))
        self?.beat()
      }
    }
  }

  /// Sends a chunk of the caller's audio, or keeps it until the call is back.
  func sendAudio(_ payload: String) {
    guard !over, opened else { return }
    guard backlog.payloads.isEmpty else {
      // Half a minute behind, the connection cannot carry the call; going on would lose words.
      if !backlog.keep(payload) { lost() }
      return
    }
    let open = socket?.isOpen == true
    let unsent = socket?.unsentBytes ?? 0
    guard resume != nil else {
      if open, unsent <= Self.maxUnsentBytes { send(Outgoing(type: "audio", payload: payload)) }
      return
    }
    if open {
      if unsent <= Self.maxUnsentBytes { unsentLimit = Self.maxUnsentBytes }
      if unsent > unsentLimit { return }
    }
    let chunk = number(payload)
    if open { send(chunk) }
  }

  /// Sends what the caller said before the call was ready; live audio follows it.
  func sendBacklog(_ backlog: WatchCallBacklog) {
    guard !over, ready else { return }
    self.backlog = backlog
    backlogAt = now()
    catchUp()
  }

  /// Says that the caller heard a gap in the bot's speech. It is worth nothing later, so a lost
  /// connection drops it.
  func reportGap(ms: Int, lateMs: Int) {
    if !over, !away { send(Outgoing(type: "gap", ms: ms, lateMs: lateMs)) }
  }

  /// Keeps the connection going. It has its own timer; the microphone calls it too, since timers
  /// run late while the screen is off.
  func beat() {
    guard !over else { return }
    let now = now()
    let stoodStill = now - beatAt > Self.stalled
    beatAt = now
    guard ready else {
      if now - startedAt > Self.startLimit { lost() } else if !opened { tryToConnect() }
      return
    }
    // A server that cannot hold a call says nothing about its connection either.
    guard let resume else { return catchUp() }
    if away {
      if now - heardAt > resume.holdMs / 1000 { lost() } else { tryToConnect() }
      return
    }
    // After a standstill, what arrived meanwhile is yet to be read.
    if stoodStill { heardAt = now }
    if now - heardAt > Self.silentLimit { return leave() }
    if now - aliveAt >= Self.aliveEvery { sayAlive() }
    catchUp()
  }

  /// Ends the call from this side.
  func end() {
    guard !over else { return }
    finish()
    let socket = detach()
    if socket?.isOpen == true { socket?.send(Self.encode(Outgoing(type: "end"))) }
    socket?.close(code: 1000)
  }

  private func sayAlive() {
    aliveAt = now()
    send(Outgoing(type: "alive", received: received))
  }

  private func catchUp() {
    guard !backlog.payloads.isEmpty, let socket, socket.isOpen else { return }
    let now = now()
    backlogAllowance = min(
      Self.backlogBurst, backlogAllowance + (now - backlogAt) * Self.backlogPerSecond)
    backlogAt = now
    var inFlight = max(
      socket.unsentBytes,
      unconfirmed.reduce(0) { $0 + $1.payload.utf8.count + Self.envelopeBytes })
    while let payload = backlog.payloads.first {
      let bytes = payload.utf8.count + Self.envelopeBytes
      guard Double(bytes) <= backlogAllowance, inFlight + bytes <= Self.maxBacklogInFlight
      else { return }
      backlogAllowance -= Double(bytes)
      inFlight += bytes
      _ = backlog.takeFirst()
      if resume == nil { send(Outgoing(type: "audio", payload: payload)) }
      else { send(number(payload)) }
    }
  }

  private func number(_ payload: String) -> Chunk {
    sent += 1
    let chunk = Chunk(seq: sent, payload: payload)
    unconfirmed.append(chunk)
    return chunk
  }

  private func send(_ chunk: Chunk) {
    send(Outgoing(type: "audio", seq: chunk.seq, payload: chunk.payload))
  }

  private func send(_ message: Outgoing) {
    if let socket, socket.isOpen { socket.send(Self.encode(message)) }
  }

  private static func encode(_ message: Outgoing) -> String {
    let encoder = JSONEncoder()
    // Quiet sound is full of slashes in Base64; escaped, it would take up to twice the room.
    encoder.outputFormatting = .withoutEscapingSlashes
    return (try? encoder.encode(message)).map { String(decoding: $0, as: UTF8.self) } ?? ""
  }

  private func tryToConnect() {
    guard let host else { return }
    let now = now()
    if attempts > 0 {
      let patience = min(Self.firstAttempt + Double(attempts - 1), Self.longestAttempt)
      guard now - attemptAt >= (socket == nil ? Self.retryEvery : patience) else { return }
    }
    drop()
    attempts += 1
    attemptAt = now
    let socket = host.linkOpens(returning: away)
    self.socket = socket
    socket.onOpen = { [weak self] in self?.didOpen() }
    socket.onText = { [weak self] in self?.take($0) }
    socket.onClose = { [weak self] in self?.didClose(status: $0) }
  }

  private func didOpen() {
    guard !over else { return }
    opened = true
    guard away, let resume else { return }
    send(Outgoing(type: "return", token: resume.token, received: received))
    for chunk in unconfirmed { send(chunk) }
    sayAlive()
    unsentLimit = Self.maxUnsentBytes + (socket?.unsentBytes ?? 0)
  }

  private func didClose(status: Int?) {
    guard !over else { return }
    _ = detach()
    if away { return }
    if resume != nil { leave() }
    else if opened || status != nil { lost(status: status) }
  }

  private func take(_ text: String) {
    guard !over, let message = try? JSONDecoder().decode(Message.self, from: Data(text.utf8))
    else { return }
    if !away { heardAt = now() }
    switch message.type {
    case "alive":
      confirm(message.received)
      return
    case "returned":
      away = false
      heardAt = now()
      attempts = 0
      confirm(message.received)
      host?.linkCameBack()
      return
    case "ready":
      ready = true
      resume = message.resume
      attempts = 0
    case "closed":
      finish()
      detach()?.close(code: 1000)
    default:
      if let seq = message.seq { received = seq }
    }
    host?.linkReceived(message)
  }

  private func confirm(_ received: Int?) {
    guard let received else { return }
    unconfirmed.removeAll { $0.seq <= received }
  }

  private func leave() {
    drop()
    away = true
    // A returned call may send all it has at once.
    backlog.payloads.forEach { _ = number($0) }
    backlog = WatchCallBacklog()
    host?.linkWentAway()
    if !over { tryToConnect() }
  }

  /// Gives up on a socket without ending the call.
  private func drop() { detach()?.close(code: Self.lostCode) }

  private func detach() -> WatchCallSocket? {
    let socket = self.socket
    self.socket = nil
    socket?.onOpen = nil
    socket?.onText = nil
    socket?.onClose = nil
    return socket
  }

  private func lost(status: Int? = nil) {
    drop()
    finish()
    host?.linkLost(status: status)
  }

  private func finish() {
    over = true
    ticker?.cancel()
    backlog = WatchCallBacklog()
    unconfirmed = []
  }
}
