import Foundation
import Observation
import WatchConnectivity

/// Asks the iPhone, and keeps what it last said.
@MainActor @Observable
final class WatchConnection: NSObject, WCSessionDelegate {
  private(set) var reachable = false
  private(set) var chatRevision: String?
  private(set) var identityRevision: String?
  private(set) var rosterRevision: String?
  private(set) var callIdentity: String?

  override init() {
    super.init()
    WCSession.default.delegate = self
    WCSession.default.activate()
  }

  nonisolated func session(
    _ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?
  ) {
    sessionReachabilityDidChange(session)
  }

  nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
    Task { @MainActor in
      updateRevisions()
      reachable = WCSession.default.isReachable
    }
  }

  nonisolated func session(
    _ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]
  ) {
    Task { @MainActor in updateRevisions() }
  }

  private func updateRevisions() {
    let session = WCSession.default
    guard session.activationState == .activated else { return }
    let context = session.receivedApplicationContext
    identityRevision = context[WatchContext.identityRevision] as? String
    rosterRevision = context[WatchContext.rosterRevision] as? String
    chatRevision = context[WatchContext.chatRevision] as? String
    guard let identity = context[WatchContext.callIdentity] as? String else { return }
    if let access = WatchCallVault.load(), access.identity != identity { WatchCallVault.clear() }
    if callIdentity != identity { callIdentity = identity }
  }

  /// The saved access, unless it is for another sign-in than the iPhone has now: that one cannot
  /// be told apart, and so not removed, while the watch is locked.
  private var savedAccess: WatchCallAccess? {
    WatchCallVault.load().flatMap { [nil, $0.identity].contains(callIdentity) ? $0 : nil }
  }
  /// The Space whose bots can be called without asking the iPhone; nil while the watch is locked too.
  var callSpace: String? { savedAccess?.spaceId }

  /// What opens a live call: the saved access, or a new one from the iPhone.
  func callAccess(renew: Bool = false) async throws -> WatchCallAccess {
    if renew { WatchCallVault.clear() }
    if let access = savedAccess, access.lasts(.seconds(60)) { return access }
    guard let access = try await request(WatchRequest(action: .callAccess)).callAccess else {
      throw WatchFailure.unavailable
    }
    WatchCallVault.save(access)
    return access
  }

  /// Keeps the saved access fresh while the iPhone is near, so calls work without it later.
  func refreshCallAccess(liveSpace: String?) async {
    if liveSpace == "" { return WatchCallVault.clear() }
    guard liveSpace != nil, savedAccess?.lasts(.seconds(29 * 24 * 60 * 60)) != true else { return }
    guard let access = try? await request(WatchRequest(action: .callAccess)).callAccess else { return }
    WatchCallVault.save(access)
  }

  /// Delivered when the iPhone is back, if it is away now.
  func file(_ call: WatchEndedCall) {
    guard let data = try? JSONEncoder().encode(call) else { return }
    WCSession.default.transferUserInfo([WatchEndedCall.key: data])
  }

  func request(_ request: WatchRequest) async throws -> WatchReply {
    guard WCSession.default.isReachable else { throw WatchFailure.unavailable }
    let data = try JSONEncoder().encode(request)
    let received: Data = try await withCheckedThrowingContinuation { continuation in
      WCSession.default.sendMessageData(data) {
        continuation.resume(returning: $0)
      } errorHandler: { _ in
        let error: WatchFailure
        switch request.action {
        case .send: error = .sendUnconfirmed
        case .answer: error = .answerUnconfirmed
        case .transcribe: error = .voiceFailed
        case .chats, .thread, .wait, .picture, .callAccess: error = .unavailable
        }
        continuation.resume(throwing: error)
      }
    }
    let reply = try JSONDecoder().decode(WatchReply.self, from: received)
    if let error = reply.error { throw error }
    return reply
  }

  /// Sends a recording in parts that each fit one message, and answers its words.
  func transcribe(_ audio: Data, scope: UUID, chat: WatchChat) async throws -> String {
    let id = UUID()
    let size = 40_000
    let parts = (audio.count + size - 1) / size
    var reply = WatchReply()
    for part in 0..<parts {
      let start = audio.startIndex + part * size
      try Task.checkCancellation()
      reply = try await request(
        WatchRequest(
          action: .transcribe, scope: scope, chat: chat, nonce: id,
          audio: audio[start..<min(start + size, audio.endIndex)], part: part, parts: parts))
    }
    return reply.text ?? ""
  }
}

private extension WatchCallAccess {
  func lasts(_ time: Duration) -> Bool {
    WatchDate.parse(expiresAt).map { $0 > .now + TimeInterval(time.components.seconds) } == true
  }
}
