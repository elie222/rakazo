import AVFoundation
import Observation
import WatchKit

/// One live call with a bot, straight from the watch to the server. It outlives the screens, so it
/// goes on with the wrist down.
@MainActor @Observable
final class WatchCall: WatchCallLinkHost {
  enum Phase: Equatable { case connecting, listening, thinking, speaking }

  enum Ending: Equatable {
    /// Someone hung up.
    case done
    case failed(WatchCallFailure)
  }

  let bot: WatchShelfChat
  private(set) var phase = Phase.connecting
  /// The connection is gone and the call is being taken back.
  private(set) var away = false
  private(set) var ending: Ending?
  /// Work went to the bot during the call, so it can ask for something.
  private(set) var handedOver = 0
  /// The microphone is on, so the caller can speak, even while the call still connects.
  private(set) var hearing = false
  var muted = false
  var volume = WatchCallVolume(savedIn: .standard) {
    didSet {
      audio.gain = volume.gain
      volume.save(in: .standard)
    }
  }

  /// Reads the saved access, or asks the iPhone for a new one.
  @ObservationIgnored private let access: (_ renew: Bool) async throws -> WatchCallAccess
  @ObservationIgnored private let file: (WatchEndedCall) -> Void
  @ObservationIgnored private let audio = WatchCallAudio()
  @ObservationIgnored private var link: WatchCallLink?
  /// Held for the whole call, so a watch that locks can still take it back.
  @ObservationIgnored private var opened: WatchCallAccess?
  @ObservationIgnored private var owner: WatchCallOwner
  @ObservationIgnored private let callId = UUID().uuidString.lowercased()
  @ObservationIgnored private var readyAt: Date?
  /// What the caller said before the call was ready. It goes to the server only once that has
  /// accepted the call, and with it checked who calls and what they agreed to share.
  @ObservationIgnored private var early = WatchCallBacklog()
  @ObservationIgnored private var renewed = false
  @ObservationIgnored private var awayCue: Task<Void, Never>?
  @ObservationIgnored private var awayCued = false
  /// The bot said goodbye; its last words are still playing.
  @ObservationIgnored private var leaving = false
  /// When the last chunk of a reply the caller cut off arrived.
  @ObservationIgnored private var skippingAt: Double?

  /// A connection that is back sooner than this needs no word about it.
  private static let awayCueAfter: Duration = .seconds(1)
  private static let farewellLimit: Duration = .seconds(4)
  /// The server sends a reply without gaps of this length, so what comes after one is new.
  private static let replyGap = 0.6

  init(
    bot: WatchShelfChat, identity: String?,
    access: @escaping (_ renew: Bool) async throws -> WatchCallAccess,
    file: @escaping (WatchEndedCall) -> Void
  ) {
    self.bot = bot
    owner = WatchCallOwner(identity)
    self.access = access
    self.file = file
    audio.gain = volume.gain
    audio.onCapture = { [weak self] in self?.captured($0) }
    audio.onDrained = { [weak self] in self?.drained() }
    audio.onInterrupted = { [weak self] in self?.hearing = false }
    audio.onGap = { [weak self] in self?.link?.reportGap(ms: $0, lateMs: $1) }
    audio.onFailed = { [weak self] in self?.finish(.failed(.sound)) }
  }

  /// Speaking stops a reply, and a tap always does, as in a noisy place.
  var tapInterrupts: Bool { phase == .speaking }
  /// The microphone waits while the bot speaks, so only a tap stops it.
  var onlyTapInterrupts: Bool { tapInterrupts && audio.hearsItself }

  func start() async {
    guard await AVAudioApplication.requestRecordPermission() else {
      return finish(.failed(.microphone))
    }
    guard ending == nil else { return }
    // The caller speaks right after the tap, so the microphone does not wait for the iPhone.
    let opening = Task { try await access(false) }
    do { try await audio.start() } catch { return finish(.failed(.sound)) }
    do {
      let access = try await opening.value
      guard ending == nil else { return }
      guard owner.matches(access.identity) else { return finish(.failed(.refused)) }
      opened = access
    } catch {
      return finish(.failed(.access(error as? WatchFailure ?? .unavailable)))
    }
    connect()
  }

  func hangUp() { finish(.done) }

  /// Cuts the bot off.
  func interrupt() {
    guard phase == .speaking else { return }
    audio.flush()
    skippingAt = ProcessInfo.processInfo.systemUptime
    phase = .listening
    WKInterfaceDevice.current().play(.click)
  }

  func appBecameActive() { audio.appBecameActive() }

  /// The iPhone signed out, or opened another account, server or Space.
  func identityChanged(to identity: String) {
    if !owner.matches(identity) { finish(.failed(.refused)) }
  }

  private func connect() {
    guard ending == nil else { return }
    let link = WatchCallLink(host: self)
    self.link = link
    link.start()
  }

  private func finish(_ ending: Ending) {
    guard self.ending == nil else { return }
    self.ending = ending
    awayCue?.cancel()
    link?.end()
    link = nil
    early = WatchCallBacklog()
    audio.stop()
    WKInterfaceDevice.current().play(ending == .done ? .stop : .failure)
    if let readyAt, let opened {
      file(
        WatchEndedCall(
          identity: opened.filingIdentity, spaceId: opened.spaceId, botId: bot.id, callId: callId,
          durationSeconds: max(0, Int(Date.now.timeIntervalSince(readyAt)))))
    }
    opened = nil
  }

  private func captured(_ data: Data) {
    link?.beat()
    guard ending == nil else { return }
    if !hearing {
      hearing = true
      if phase == .connecting { WKInterfaceDevice.current().play(.start) }
    }
    guard !muted, !leaving, !(audio.playing && audio.hearsItself) else { return }
    let payload = data.base64EncodedString()
    if readyAt != nil { link?.sendAudio(payload) }
    // Losing words without a sign would be worse than a call that did not start.
    else if !early.keep(payload) { finish(.failed(.start)) }
  }

  private func drained() {
    if leaving { finish(.done) } else if phase == .speaking { phase = .listening }
  }

  // MARK: WatchCallLinkHost

  func linkOpens(returning: Bool) -> WatchCallSocket {
    var components = URLComponents(string: opened?.apiBase ?? "") ?? URLComponents()
    components.scheme = components.scheme == "http" ? "ws" : "wss"
    components.path += "/api/voice/live"
    components.queryItems = [
      .init(name: "botId", value: bot.id), .init(name: "callId", value: callId),
      .init(name: "resume", value: returning ? "return" : "offer"),
      .init(name: "player", value: "watch"),
    ]
    var request = URLRequest(url: components.url ?? URL(filePath: "/"), timeoutInterval: 15)
    request.networkServiceType = .avStreaming
    for (name, value) in opened?.headers ?? [:] { request.setValue(value, forHTTPHeaderField: name) }
    request.setValue("rakazo://", forHTTPHeaderField: "origin")
    request.setValue("Bearer \(opened?.credential ?? "")", forHTTPHeaderField: "authorization")
    return WatchCallURLSocket(request)
  }

  func linkReceived(_ message: WatchCallLink.Message) {
    switch message.type {
    case "ready":
      readyAt = .now
      phase = .listening
      link?.sendBacklog(early)
      early = WatchCallBacklog()
    case "audio":
      guard let payload = message.payload, let data = Data(base64Encoded: payload) else { return }
      let now = ProcessInfo.processInfo.systemUptime
      if let skippingAt, now - skippingAt < Self.replyGap {
        self.skippingAt = now
        return
      }
      skippingAt = nil
      audio.play(data, afterPauseMs: message.pauseMs)
      phase = .speaking
    case "speech_started":
      skippingAt = nil
      audio.flush()
      phase = .listening
    case "phase":
      switch message.phase {
      case "thinking":
        handedOver += 1
        if !audio.playing { phase = .thinking }
      case "listening": if !audio.playing { phase = .listening }
      default: break
      }
    case "closed":
      if let error = message.error { finish(.failed(.server(error))) }
      else if audio.playing { leave() }
      else { finish(.done) }
    default: break
    }
  }

  func linkWentAway() {
    away = true
    awayCue = Task {
      try? await Task.sleep(for: Self.awayCueAfter)
      guard !Task.isCancelled else { return }
      awayCued = true
      WKInterfaceDevice.current().play(.retry)
    }
  }

  func linkCameBack() {
    away = false
    awayCue?.cancel()
    if awayCued { WKInterfaceDevice.current().play(.success) }
    awayCued = false
  }

  func linkLost(status: Int?) {
    link = nil
    guard readyAt == nil else { return finish(.failed(.connection)) }
    guard status == 401, !renewed else { return finish(.failed(status == 401 ? .refused : .start)) }
    // The server no longer takes the saved access. The same sign-in gets the call going again; a new
    // one, as after a password change, is saved for the next try.
    renewed = true
    Task {
      do {
        let renewed = try await access(true)
        // A new sign-in can be another person's, who must not get what was said for this one.
        guard owner.matches(renewed.identity) else { return finish(.failed(.start)) }
        opened = renewed
      } catch { return finish(.failed(.refused)) }
      connect()
    }
  }

  /// Lets the goodbye play to its end.
  private func leave() {
    leaving = true
    Task {
      try? await Task.sleep(for: Self.farewellLimit)
      finish(.done)
    }
  }
}

enum WatchCallFailure: Equatable {
  /// What the server said.
  case server(String)
  case access(WatchFailure)
  case start, connection, refused, sound, microphone
}
