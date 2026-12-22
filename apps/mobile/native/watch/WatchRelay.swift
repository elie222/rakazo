import CryptoKit
import Foundation
import OSLog
import Security
import UIKit
import ImageIO
import WatchConnectivity

/// Uses the phone's existing session and server. The session never crosses WatchConnectivity.
///
/// What does cross, for live calls without the iPhone, is in `WatchCallAccess` alone: a credential
/// that opens live calls in one Space and nothing else, and the headers the user set for their own
/// server, without which an access proxy would turn the watch away.
@MainActor
final class WatchRelay: NSObject, WCSessionDelegate {
  static let shared = WatchRelay()
  private static let surfaceHeader = "x-rakazo-client-surface"
  private static let unfiledCallsKey = "rakazo.watch_unfiled_calls"
  private static let logger = Logger(subsystem: "com.rakazo.app", category: "WatchRelay")
  /// Keychain updates wait on another process for as long as it takes, so never on the main thread.
  private static let keychain = DispatchQueue(label: "com.rakazo.watch-keychain", qos: .utility)
  private var scope: UUID?
  private var identityRevision = UUID()
  private var rosterRevision = UUID()
  private var sessionReady = true
  private var signedOut = false
  private var selectedSpace: String?
  private var scopedSession: RakazoSession?
  private var chats: [WatchChat] = []
  /// The picture avatars of the listed bots, for the face's sharper copies.
  private struct FaceSource {
    let spaceId: String
    let value: String
    let version: String
    var key: String { "\(version)-\(WatchRelay.facePixels)-2" }
  }
  private var pictures: [String: FaceSource] = [:]
  /// The recording the watch is sending in parts.
  private var upload: (id: UUID, scope: UUID, chat: WatchChat, parts: Int, next: Int, audio: Data)?
  /// Where each chat's last read left off, so a wait hears only what came after it.
  private var cursors: [String: Int] = [:]
  /// Small pictures of the listed chats, or that there is none, kept with a fingerprint of what they
  /// came from, so reloads skip fetching and decoding.
  private var avatars: [String: (source: Int, picture: WatchPicture?)] = [:]
  private var waiting: Task<(changed: Bool, through: Int), Error>?
  private var filing = false
  /// Calls that ended on the watch and are not in the chat yet. The watch hands each over once,
  /// often as the app starts and has no session or network, so they outlive the process.
  private var unfiledCalls: [WatchEndedCall] {
    get {
      UserDefaults.standard.data(forKey: Self.unfiledCallsKey)
        .flatMap { try? JSONDecoder().decode([WatchEndedCall].self, from: $0) } ?? []
    }
    set {
      UserDefaults.standard.set(try? JSONEncoder().encode(newValue), forKey: Self.unfiledCallsKey)
    }
  }

  private enum Change: String { case chat, roster, space, sessionUnavailable, sessionReady }

  func activate() {
    guard WCSession.isSupported() else { return }
    WCSession.default.delegate = self
    WCSession.default.activate()
    keepSessionReadableWhileLocked()
    // Leaving the foreground comes before the lock, so items the app created meanwhile
    // (a new Space choice, server headers) are covered too.
    for name in [
      UIApplication.protectedDataDidBecomeAvailableNotification,
      UIApplication.willResignActiveNotification,
    ] {
      _ = NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) {
        [weak self] _ in DispatchQueue.main.async { self?.keepSessionReadableWhileLocked() }
      }
    }
    // The relay lives for the process. Enqueue session changes in order without making
    // the React Native thread wait on the main queue.
    _ = NotificationCenter.default.addObserver(
      forName: Notification.Name("RakazoWatchChatChanged"), object: nil, queue: nil
    ) { [weak self] notification in
      guard let kind = notification.object as? String, let change = Change(rawValue: kind)
      else { return }
      let selectedSpace = notification.userInfo?["spaceId"] as? String
      DispatchQueue.main.async { [weak self] in self?.chatChanged(change, selectedSpace: selectedSpace) }
    }
  }

  private func chatChanged(_ change: Change, selectedSpace: String?) {
    keepSessionReadableWhileLocked()
    switch change {
    case .sessionUnavailable:
      sessionReady = false
      self.selectedSpace = nil
      clearScope()
      // The app also says this for a moment when it starts or changes accounts, and when it
      // starts on a locked iPhone and cannot read its session. Over a sign-out the watch ends its
      // call and forgets its access.
      Task {
        try? await Task.sleep(for: .seconds(5))
        guard !sessionReady, UIApplication.shared.isProtectedDataAvailable else { return }
        signedOut = true
        publishRevision()
      }
    case .sessionReady:
      sessionReady = true
      signedOut = false
      clearScope()
    case .space:
      // The watch lists every Space, so a new choice on the iPhone only reorders the list.
      self.selectedSpace = selectedSpace
      pictures = [:]
      rosterRevision = UUID()
    case .roster:
      pictures = [:]
      rosterRevision = UUID()
    case .chat:
      break
    }
    publishRevision()
    Task { await fileEndedCalls() }
  }

  /// The watch asks while the iPhone sleeps, so the session items expo-secure-store saved as
  /// readable only while unlocked become readable after the first unlock. A new sign-in saves
  /// fresh items, so this runs again on every session change.
  private func keepSessionReadableWhileLocked() {
    let keys = ["rakazo.session_token", "rakazo.api_base", "rakazo.space_id", "rakazo.server_headers"]
    Self.keychain.async {
      for key in keys {
        for service in ["app:no-auth", "app"] {
          let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: Data(key.utf8),
          ]
          SecItemUpdate(
            query as CFDictionary,
            [kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock] as CFDictionary)
        }
      }
    }
  }

  /// Empty when signed out; nil when the iPhone cannot tell, as before its first unlock.
  private func publishedCallIdentity() -> String? {
    guard sessionReady else { return signedOut ? "" : nil }
    do {
      let session = try currentSession()
      return callIdentity(session, spaceId: session.selectedSpaceId)
    }
    catch WatchFailure.unlockPhone { return nil }
    catch { return "" }
  }

  /// A fingerprint, so the watch can tell that the sign-in, server or Space changed.
  private func callIdentity(_ session: RakazoSession, spaceId: String?) -> String {
    let headers = session.headers.sorted { $0.key < $1.key }.flatMap { [$0.key, $0.value] }
    let parts = [session.apiBase, session.token, spaceId ?? ""] + headers
    return SHA256.hash(data: Data(parts.joined(separator: "\n").utf8))
      .prefix(16).map { String(format: "%02x", $0) }.joined()
  }

  private func clearScope() {
    identityRevision = UUID()
    scope = nil
    scopedSession = nil
    chats = []
    pictures = [:]
    upload = nil
    cursors = [:]
    avatars = [:]
    waiting?.cancel()
  }

  private func publishRevision() {
    let session = WCSession.default
    guard session.activationState == .activated, session.isWatchAppInstalled else { return }
    do {
      var context = [
        WatchContext.chatRevision: UUID().uuidString,
        WatchContext.rosterRevision: rosterRevision.uuidString,
        WatchContext.identityRevision: identityRevision.uuidString,
      ]
      context[WatchContext.callIdentity] = publishedCallIdentity()
      try session.updateApplicationContext(context)
    } catch {
      // Only log the error code. The watch re-reads when it reconnects or comes to the foreground.
      Self.logger.warning("Watch revision delivery failed (code: \((error as NSError).code, privacy: .public))")
    }
  }

  nonisolated func session(
    _ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?
  ) {
    if state == .activated { Task { @MainActor in publishRevision() } }
  }

  nonisolated func sessionDidBecomeInactive(_ session: WCSession) {}

  nonisolated func sessionDidDeactivate(_ session: WCSession) { session.activate() }

  nonisolated func session(
    _ session: WCSession, didReceiveMessageData data: Data,
    replyHandler: @escaping (Data) -> Void
  ) {
    Task { @MainActor in
      // A watch message wakes the app in the background; finish the answer before it suspends.
      let background = UIApplication.shared.beginBackgroundTask(withName: "WatchRequest") {
        self.waiting?.cancel()
      }
      defer { UIApplication.shared.endBackgroundTask(background) }
      var response: WatchReply
      do {
        guard data.count <= 65_536 else { throw WatchFailure.rejected }
        let request = try JSONDecoder().decode(WatchRequest.self, from: data)
        response = try await handle(request)
      } catch let error as WatchFailure {
        response = WatchReply(error: error)
      } catch MessageBotError.signedOut {
        response = WatchReply(error: .signIn)
      } catch MessageBotError.consentRequired {
        response = WatchReply(error: .consent)
      } catch {
        response = WatchReply(error: .unavailable)
      }
      do { replyHandler(try JSONEncoder().encode(response)) }
      catch { replyHandler(Data()) }
    }
  }

  nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any]) {
    guard let data = userInfo[WatchEndedCall.key] as? Data,
      let call = try? JSONDecoder().decode(WatchEndedCall.self, from: data)
    else { return }
    Task { @MainActor in
      unfiledCalls.append(call)
      await fileEndedCalls()
    }
  }

  private func fileEndedCalls() async {
    guard sessionReady, !filing, !unfiledCalls.isEmpty else { return }
    filing = true
    let background = UIApplication.shared.beginBackgroundTask(withName: "WatchEndedCall")
    defer {
      filing = false
      UIApplication.shared.endBackgroundTask(background)
    }
    while let call = unfiledCalls.first {
      do { try await file(call) }
      catch MessageBotError.rejected(let status, _) where status != 429 {
        // The server would refuse it later too, as when the bot is gone.
      } catch {
        Self.logger.warning("Filing a watch call failed (code: \((error as NSError).code, privacy: .public))")
        return
      }
      unfiledCalls.removeFirst()
    }
  }

  /// Files the call in the chat, as the app does when it hangs up itself.
  private func file(_ call: WatchEndedCall) async throws {
    let session = try currentSession()
    guard callIdentity(session, spaceId: call.spaceId) == call.identity else { return }
    let _: WatchAcknowledgement = try await session.rpc(
      "threads/endCall",
      ["botId": call.botId, "callId": call.callId, "durationSeconds": call.durationSeconds],
      spaceId: call.spaceId, timeout: 20)
  }

  /// The same account on the same server. The Space the iPhone shows does not matter, since each
  /// chat names its own.
  private func sameSession(_ first: RakazoSession, _ second: RakazoSession) -> Bool {
    first.apiBase == second.apiBase && first.token == second.token && first.headers == second.headers
  }

  private func currentSession() throws -> RakazoSession {
    guard sessionReady else { throw WatchFailure.signIn }
    let session: RakazoSession
    do {
      session = try RakazoSession.load()
    } catch MessageBotError.signedOut where !UIApplication.shared.isProtectedDataAvailable {
      // Before the first unlock after a restart, the Keychain stays closed.
      throw WatchFailure.unlockPhone
    }
    // The app announces its selection before the Keychain write completes.
    let spaceId: String?
    if let selectedSpace {
      spaceId = selectedSpace.isEmpty ? nil : selectedSpace
    } else {
      spaceId = session.selectedSpaceId
    }
    return RakazoSession(
      apiBase: session.apiBase, token: session.token, selectedSpaceId: spaceId,
      headers: session.headers.merging([Self.surfaceHeader: "watch"]) { _, surface in surface })
  }

  private func verify(_ session: RakazoSession, revision: UUID) throws {
    guard revision == identityRevision, try sameSession(session, currentSession()) else {
      throw WatchFailure.reload
    }
  }

  private func handle(_ request: WatchRequest) async throws -> WatchReply {
    let revision = identityRevision
    let requestedRoster = rosterRevision
    let session = try currentSession()
    // The phone may have missed a revocation while its roster stream was asleep.
    if request.action == .picture {
      guard let scope, request.scope == scope, let scopedSession, sameSession(scopedSession, session),
        let bot = request.bot, let picture = pictures[bot], request.pictureKey == picture.key
      else { throw WatchFailure.reload }
      guard try await session.canReadAvatar(spaceId: picture.spaceId, bot: bot, version: picture.version)
      else { throw WatchFailure.reload }
      try verify(session, revision: revision)
      guard requestedRoster == rosterRevision, pictures[bot]?.key == picture.key else { throw WatchFailure.reload }
      return WatchReply(picture: facePicture(picture.value))
    }
    if request.action == .callAccess {
      let access = try await callAccess(session)
      try verify(session, revision: revision)
      return WatchReply(callAccess: access)
    }


    if request.action == .chats {
      // Paired devices can update independently across many releases. Older watches
      // need voice status on the roster and send chat IDs without a Space.
      async let voice: WatchVoiceStatus? = request.includeVoiceStatus != false
        ? try? session.rpc("voice/status", [:], spaceId: session.selectedSpaceId, timeout: 8) : nil
      let list = try await roster(session)
      // Unknown when the status cannot be read: the watch still offers to listen.
      let status = await voice
      let spaces = ([list.current] + list.spaces.filter { $0.id != list.current.id })
        .filter { $0.paused != true }
      try verify(session, revision: revision)
      guard requestedRoster == rosterRevision else { throw WatchFailure.reload }
      if scopedSession.map({ sameSession($0, session) }) != true {
        scope = UUID()
        scopedSession = session
      }
      let named = spaces.count > 1
      let entries = spaces.flatMap { space in
        let name = named ? space.name : nil
        return space.bots.map { (WatchChat.Kind.bot, $0, space.id, name) }
          + space.groups.map { (WatchChat.Kind.group, $0, space.id, name) }
      }
      // Room for the pictures of a dozen or so bots, which the size check below trims if needed.
      var avatarBudget = 40_000
      let open = entries.filter { $0.1.archivedAt == nil }
      let sorted = open.sorted { $0.1.updatedAt > $1.1.updatedAt }
      // The chat a complication opened stays listed, so the watch can open it.
      let pinned = request.chat.flatMap { chat in
        sorted.first { $0.0 == chat.kind && $0.1.id == chat.id }
      }
      var listed = Array(sorted.prefix(60))
      if let pinned, !listed.contains(where: { $0.1.id == pinned.1.id }) { listed.append(pinned) }
      await loadDrawnAvatars(
        of: listed.filter { $0.0 == .bot }.map { (bot: $0.1, spaceId: $0.2) }, session: session)
      try verify(session, revision: revision)
      guard requestedRoster == rosterRevision else { throw WatchFailure.reload }
      var rows = listed
        .map { kind, entry, spaceId, space in
          var row = WatchChatRow(
            chat: WatchChat(kind: kind, id: entry.id, name: entry.name, spaceId: spaceId),
            preview: String(entry.preview?.prefix(100) ?? ""), updatedAt: entry.updatedAt, space: space)
          if let color = entry.color {
            let picture = avatarBudget > 0 ? cachedAvatar(entry) : nil
            // A picture that does not fit shows as its main color.
            row.color = watchColor(color) ?? picture?.color
            if let avatar = picture?.data, avatar.count <= avatarBudget {
              avatarBudget -= avatar.count
              row.avatar = avatar
            }
          }
          return row
        }
      let listedBots = sorted.filter { $0.0 == .bot }.prefix(100)
      var updated: [String: FaceSource] = [:]
      // Bound separate photo transfers without shortening the complication picker.
      for (_, entry, spaceId, _) in listedBots {
        if updated.count == 16 { break }
        guard let value = entry.color, value.hasPrefix("data:image/") else { continue }
        if let cached = pictures[entry.id], cached.spaceId == spaceId, cached.value == value {
          updated[entry.id] = cached
        } else {
          let version = SHA256.hash(data: Data(value.utf8)).prefix(16).map { String(format: "%02x", $0) }.joined()
          updated[entry.id] = FaceSource(spaceId: spaceId, value: value, version: version)
        }
      }
      pictures = updated
      var bots = listedBots.map { _, entry, spaceId, space in
        WatchBot(
          id: entry.id, name: String(entry.name.prefix(60)),
          color: entry.color.flatMap { watchColor($0) ?? cachedColor(entry) },
          space: space, spaceId: spaceId,
          picture: pictures[entry.id]?.key)
      }
      avatars = avatars.filter { id, _ in rows.contains { $0.id == id } || bots.contains { $0.id == id } }
      // A watch message carries about 64 KB: drop pictures, then the oldest chats, to fit.
      let encoder = JSONEncoder()
      while let data = try? encoder.encode(WatchReply(scope: scope, chats: rows, bots: bots)),
        data.count > 60_000
      {
        if let index = rows.lastIndex(where: { $0.avatar != nil }) { rows[index].avatar = nil }
        else if bots.count > 1 && rows.count <= 1 { bots.removeLast() }
        else if let index = rows.lastIndex(where: { $0.id != pinned?.1.id }) { rows.remove(at: index) }
        else { break }
      }
      // Newest first within each Space, and the Spaces in the iPhone's order.
      let order = Dictionary(uniqueKeysWithValues: spaces.enumerated().map { ($1.id, $0) })
      rows = rows.enumerated().sorted {
        (order[$0.element.chat.spaceId ?? ""] ?? 0, $0.offset) < (order[$1.element.chat.spaceId ?? ""] ?? 0, $1.offset)
      }.map(\.element)
      chats = rows.map(\.chat)
      return WatchReply(
        scope: scope, chats: rows, bots: bots, transcribe: status?.transcribe,
        liveSpace: status.map { $0.realtime == true ? list.current.id : "" })
    }

    guard let scope, request.scope == scope, let scopedSession, sameSession(scopedSession, session),
      let chat = listedChat(request), let spaceId = chat.spaceId
    else { throw WatchFailure.reload }
    let target = [chat.kind.targetKey: chat.id]

    if request.action == .thread {
      async let voice: WatchVoiceStatus? = request.includeVoiceStatus == true
        ? try? session.rpc("voice/status", [:], spaceId: spaceId, timeout: 8) : nil
      let userId = try await session.currentUserId()
      try verify(session, revision: revision)
      let thread = try await readThread(target, session: session, spaceId: spaceId)
      let transcribe = await voice?.transcribe
      try verify(session, revision: revision)
      cursors[chat.id] = thread.cursor
      return WatchReply(
        messages: thread.watchMessages(for: userId),
        botWorking: thread.activeRuns?.contains {
          ["queued", "leased", "running"].contains($0.status)
        } == true, transcribe: transcribe)
    }

    if request.action == .transcribe {
      guard let audio = try receive(request, scope: scope, chat: chat) else { return WatchReply() }
      var consent = target
      consent["voiceOperation"] = "transcribe"
      try await session.requireConsent(consent, uses: ["voice"], spaceId: spaceId, timeout: 8)
      try verify(session, revision: revision)
      let text = try await transcribe(audio, session: session, spaceId: spaceId)
      try verify(session, revision: revision)
      return WatchReply(text: text)
    }

    if request.action == .wait {
      // Without a read to start from, the watch reads first.
      guard let cursor = cursors[chat.id] else { return WatchReply(changed: true) }
      // The watch shows one chat at a time, so a new wait replaces the last.
      waiting?.cancel()
      let wait = Task { () -> (changed: Bool, through: Int) in
        var through = cursor
        // Under the time a watch message and a background wake allow.
        let changed = try await session.waitForThreadEvent(
          target, after: cursor, spaceId: spaceId, timeout: 20
        ) { event in
          if Self.changes.contains(event.type) { return true }
          if let seq = event.seq { through = max(through, seq) }
          return false
        }
        return (changed, through)
      }
      waiting = wait
      let result: (changed: Bool, through: Int)
      do {
        result = try await wait.value
      } catch MessageBotError.signedOut {
        _ = try await session.currentUserId()
        throw WatchFailure.reload
      } catch MessageBotError.rejected(let status, _) where status == 403 || status == 404 {
        // Archived chats may still be readable but no longer have a live feed.
        throw WatchFailure.reload
      }
      try verify(session, revision: revision)
      // Only advance past ignored events if no newer read replaced the snapshot.
      if !result.changed, cursors[chat.id] == cursor { cursors[chat.id] = result.through }
      return WatchReply(changed: result.changed ? true : nil)
    }

    guard let text = request.text?.trimmingCharacters(in: .whitespacesAndNewlines),
      !text.isEmpty, text.utf8.count <= 8192, let nonce = request.nonce
    else { throw WatchFailure.rejected }
    var input: [String: Any] = target
    input["clientNonce"] = nonce.uuidString

    switch request.action {
    case .send:
      do {
        try await session.requireConsent(target, spaceId: spaceId, timeout: 8)
      } catch MessageBotError.signedOut {
        _ = try await session.currentUserId()
        throw WatchFailure.reload
      }
      try verify(session, revision: revision)
      input["text"] = text
      try await write("threads/send", input, session: session, spaceId: spaceId, failure: .sendUnconfirmed)
    case .answer:
      // Re-read the live card, so stale or forged commands cannot answer hidden fields,
      // change standing permissions, or approve a request the Watch could not display in full.
      let userId = try await session.currentUserId()
      try verify(session, revision: revision)
      let thread = try await readThread(target, session: session, spaceId: spaceId)
      guard let message = thread.messages.first(where: { $0.id == request.messageId }),
        let runId = message.runId, thread.ownsPendingAsk(message, userId: userId),
        let prompt = message.pendingAsk?.watchPrompt(), prompt == request.prompt, canAnswer(prompt, text)
      else { throw WatchFailure.rejected }
      try verify(session, revision: revision)
      input["runId"] = runId
      input["messageId"] = message.id
      input["answer"] = text
      try await write("threads/answer", input, session: session, spaceId: spaceId, failure: .answerUnconfirmed)
    case .chats, .thread, .wait, .transcribe, .picture, .callAccess:
      throw WatchFailure.rejected
    }
    return WatchReply()
  }

  /// Older watches omit the Space. Always route through the current account's roster.
  private func roster(_ session: RakazoSession) async throws -> WatchSpace {
    if let selected = session.selectedSpaceId {
      do {
        return try await session.rpc("spaces/list", [:], spaceId: selected, timeout: 8)
      } catch MessageBotError.signedOut {
        // A removed membership also returns 401. Let the server choose an accessible Space.
      } catch MessageBotError.rejected(let status, _) where status == 403 || status == 404 {
        // The selected Space is no longer available.
      }
    }
    return try await session.rpc("spaces/list", [:], spaceId: nil, timeout: 8)
  }

  private func listedChat(_ request: WatchRequest) -> WatchChat? {
    guard let chat = request.chat else { return nil }
    return chats.first {
      $0.kind == chat.kind && $0.id == chat.id && (chat.spaceId == nil || chat.spaceId == $0.spaceId)
    }
  }

  /// Asks the server for what the watch opens live calls with; nil when the server takes none.
  private func callAccess(_ session: RakazoSession) async throws -> WatchCallAccess? {
    let spaceId = try await roster(session).current.id
    let (status, data) = try await session.post(
      "/api/voice/live/watch", [:], spaceId: spaceId, timeout: 8)
    if status == 404 { return nil }
    guard (200..<300).contains(status) else { throw WatchFailure.unavailable }
    let issued = try JSONDecoder().decode(WatchCallCredential.self, from: data)
    return WatchCallAccess(
      identity: callIdentity(session, spaceId: session.selectedSpaceId),
      filingIdentity: callIdentity(session, spaceId: spaceId), apiBase: session.apiBase, credential: issued.credential,
      spaceId: spaceId, expiresAt: issued.expiresAt,
      headers: session.headers.filter { $0.key != Self.surfaceHeader })
  }

  /// Events after which the watch's copy of a chat is out of date.
  private static let changes: Set<String> = [
    "thread.message.created", "thread.message.updated", "thread.cleared", "thread.ask", "run.waiting_input",
    "routine.fired", "run.started", "run.completed", "run.failed", "run.cancelled", "computer.takeover.requested",
  ]

  private func readThread(
    _ target: [String: String], session: RakazoSession, spaceId: String
  ) async throws -> WatchThread {
    do {
      return try await session.rpc("threads/get", target, spaceId: spaceId, timeout: 8)
    } catch MessageBotError.signedOut {
      _ = try await session.currentUserId()
      throw WatchFailure.reload
    } catch MessageBotError.rejected(let status, _) where status == 403 || status == 404 {
      throw WatchFailure.reload
    }
  }

  /// Adds one part of a recording, answering the whole recording once its last part arrives.
  private func receive(_ request: WatchRequest, scope: UUID, chat: WatchChat) throws -> Data? {
    guard let id = request.nonce, let audio = request.audio, let part = request.part,
      let parts = request.parts, (1...16).contains(parts), (0..<parts).contains(part)
    else { throw WatchFailure.rejected }
    if part == 0 { upload = (id, scope, chat, parts, 0, Data()) }
    // A late part of a dismissed recording is refused without touching the current one.
    guard var current = upload, current.id == id else { throw WatchFailure.rejected }
    guard current.scope == scope, current.chat.spaceId == chat.spaceId,
      current.chat.kind == chat.kind, current.chat.id == chat.id, current.parts == parts,
      current.next == part, current.audio.count + audio.count <= 640_000 else {
      upload = nil
      throw WatchFailure.rejected
    }
    current.audio.append(audio)
    current.next += 1
    upload = part == parts - 1 ? nil : current
    return part == parts - 1 ? current.audio : nil
  }

  /// Turns speech into text with the voice provider the account set up, as the app's dictation does.
  private func transcribe(_ audio: Data, session: RakazoSession, spaceId: String) async throws -> String {
    var body: [String: Any] = ["audioBase64": audio.base64EncodedString(), "mimeType": "audio/m4a"]
    // Without a language the provider guesses one, and a short clip can come back in another.
    if let language = Locale.current.language.languageCode?.identifier { body["language"] = language }
    let (status, data): (Int, Data)
    do {
      (status, data) = try await session.post("/api/voice/transcribe", body, spaceId: spaceId, timeout: 30)
    } catch MessageBotError.signedOut {
      throw WatchFailure.signIn
    } catch {
      throw WatchFailure.voiceFailed
    }
    let reply = try? JSONDecoder().decode(WatchTranscript.self, from: data)
    switch status {
    case 200..<300:
      guard let reply else { throw WatchFailure.voiceFailed }
      return reply.text ?? ""
    // The server answers 409 when no voice provider is set up.
    case 409: throw WatchFailure.noVoice
    case 403 where reply?.code == "AI_CONSENT_REQUIRED": throw WatchFailure.consent
    // The voice provider account refused, for example out of credit: retrying will not help.
    case 402, 403: throw WatchFailure.voiceAccount
    default: throw WatchFailure.voiceFailed
    }
  }

  /// The six-digit hex a bot's color starts with, if it is a color.
  private func watchColor(_ value: String) -> String? {
    guard let match = value.range(of: #"^#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})(?![0-9a-fA-F])"#,
      options: .regularExpression)
    else { return nil }
    let digits = value[match].dropFirst()
    return "#" + (digits.count == 3 ? digits.map { "\($0)\($0)" }.joined() : String(digits))
  }

  // Hashing is seeded per process, which is fine for an in-memory cache.
  private func avatarSource(_ entry: WatchSpace.Chat) -> Int {
    [entry.color ?? "", entry.avatarSet ?? ""].hashValue
  }

  private func cachedAvatar(_ entry: WatchSpace.Chat) -> WatchPicture? {
    let source = avatarSource(entry)
    if let cached = avatars[entry.id], cached.source == source { return cached.picture }
    guard let value = entry.color, value.hasPrefix("data:image/") else { return nil }
    let picture = watchAvatar(value)
    avatars[entry.id] = (source, picture)
    return picture
  }

  /// The pictures the server draws for the first bots without a photo, about as many as one answer
  /// to the watch carries. A bot without one, as from an older server, shows as its color and first
  /// letter. The list waits for them a second at most; the rest come with a later one.
  private func loadDrawnAvatars(
    of bots: [(bot: WatchSpace.Chat, spaceId: String)], session: RakazoSession
  ) async {
    try? await withThrowingTaskGroup(of: (id: String, source: Int, data: Data?)?.self) { group in
      var left = 0
      for (bot, spaceId) in bots.filter({ $0.bot.color?.hasPrefix("data:image/") != true }).prefix(16) {
        let source = avatarSource(bot)
        guard avatars[bot.id]?.source != source else { continue }
        left += 1
        group.addTask {
          let path = "/api/v1/bot-avatars/\(spaceId)/\(bot.id)/small"
          guard let (status, data) = try? await session.get(path, timeout: 3) else { return nil }
          return status == 200 ? (bot.id, source, data) : status == 404 ? (bot.id, source, nil) : nil
        }
      }
      group.addTask {
        try await Task.sleep(for: .seconds(1))
        throw CancellationError()
      }
      while left > 0, let answer = try await group.next() {
        left -= 1
        if let answer {
          avatars[answer.id] = (answer.source, answer.data.map { WatchPicture(data: $0, color: nil) })
        }
      }
      group.cancelAll()
    }
  }

  // Complication-only entries download their own picture. Reuse a row color if available.
  private func cachedColor(_ entry: WatchSpace.Chat) -> String? {
    guard let cached = avatars[entry.id], cached.source == avatarSource(entry) else { return nil }
    return cached.picture?.color
  }

  nonisolated private static let facePixels = 360

  private func thumbnail(_ value: String, pixels: Int, square: Bool = false) -> CGImage? {
    guard value.hasPrefix("data:image/"), let comma = value.firstIndex(of: ","),
      let data = Data(base64Encoded: String(value[value.index(after: comma)...])),
      let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
    // Size for the shorter edge of a face crop, bounding work for extreme panoramas.
    var limit = pixels
    if square, let dimensions = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let width = dimensions[kCGImagePropertyPixelWidth] as? Int,
      let height = dimensions[kCGImagePropertyPixelHeight] as? Int, min(width, height) > 0 {
      let ratio = Double(max(width, height)) / Double(min(width, height))
      limit = Int(ceil(Double(pixels) * min(ratio, 8)))
    }
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: limit,
    ] as CFDictionary) else { return nil }
    guard square else { return image }
    let side = min(pixels, image.width, image.height)
    return image.cropping(to: CGRect(x: (image.width - side) / 2, y: (image.height - side) / 2,
      width: side, height: side))
  }

  /// A small copy of a photo that came with the list, and its average color.
  private func watchAvatar(_ value: String) -> WatchPicture? {
    guard let thumbnail = thumbnail(value, pixels: 64) else { return nil }
    return WatchPicture(
      data: UIImage(cgImage: thumbnail).jpegData(compressionQuality: 0.7), color: averageColor(thumbnail))
  }

  /// A copy as sharp as the largest complication shows it, well inside one watch message.
  private func facePicture(_ value: String) -> Data? {
    guard let thumbnail = thumbnail(value, pixels: Self.facePixels, square: true) else { return nil }
    // The reply carries the picture in base64, a third larger, inside one 64 KB message.
    let image = UIImage(cgImage: thumbnail)
    return [0.8, 0.6, 0.4].lazy.compactMap { image.jpegData(compressionQuality: $0) }.first { $0.count <= 44_000 }
  }

  /// The picture drawn into one pixel, as #RRGGBB.
  private func averageColor(_ image: CGImage) -> String? {
    var pixel = [UInt8](repeating: 0, count: 4)
    let drawn = pixel.withUnsafeMutableBytes { buffer -> Bool in
      guard let context = CGContext(
        data: buffer.baseAddress, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
      else { return false }
      context.interpolationQuality = .medium
      context.draw(image, in: CGRect(x: 0, y: 0, width: 1, height: 1))
      return true
    }
    // Premultiplied: undo the alpha so a picture with a transparent border keeps its color.
    guard drawn, pixel[3] > 0 else { return nil }
    let channels = pixel[0..<3].map { min(255, Int($0) * 255 / Int(pixel[3])) }
    return String(format: "#%02X%02X%02X", channels[0], channels[1], channels[2])
  }

  private func canAnswer(_ prompt: WatchPrompt, _ answer: String) -> Bool {
    switch prompt.kind {
    case .phone: false
    case .approval: prompt.options.contains { $0.id == answer }
    case .question: prompt.options.isEmpty || prompt.options.contains { $0.id == answer }
    }
  }

  private func write(
    _ procedure: String, _ input: [String: Any], session: RakazoSession, spaceId: String,
    failure: WatchFailure
  ) async throws {
    do {
      let _: WatchAcknowledgement = try await session.rpc(procedure, input, spaceId: spaceId, timeout: 8)
    } catch MessageBotError.signedOut {
      _ = try await session.currentUserId()
      throw WatchFailure.reload
    } catch MessageBotError.rejected {
      throw failure == .sendUnconfirmed ? WatchFailure.sendRejected : WatchFailure.rejected
    } catch {
      // A timeout or lost reply after commit is ambiguous. The watch keeps the nonce on retry.
      throw failure
    }
  }
}

private struct WatchAcknowledgement: Decodable {}

private struct WatchPicture {
  let data: Data?
  let color: String?
}

private struct WatchVoiceStatus: Decodable {
  let transcribe: Bool
  let realtime: Bool?
}

private struct WatchCallCredential: Decodable {
  let credential: String
  let expiresAt: String
}

private struct WatchTranscript: Decodable {
  let text: String?
  let code: String?
}

private struct WatchSpace: Decodable {
  struct Current: Decodable {
    let paused: Bool?
    let id: String
    let name: String
    let bots: [Chat]
    let groups: [Chat]
  }
  struct Chat: Decodable {
    let id: String
    let name: String
    let color: String?
    let avatarSet: String?
    let preview: String?
    let updatedAt: String
    let archivedAt: String?
  }
  let current: Current
  let spaces: [Current]
}
