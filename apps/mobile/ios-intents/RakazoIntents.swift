import AppIntents
import Foundation
import ImageIO
import Security
import UIKit
import UniformTypeIdentifiers

/// Sends a message to a bot from Shortcuts, Siri or the Action button without opening the app.
/// Without a chosen bot it goes to the one whose chat was opened last, so it needs no setup.
struct MessageBotIntent: AppIntent {
  static let title: LocalizedStringResource = "Message Bot"
  static let description = IntentDescription(
    "Send a message to a bot. It works on it in the background and doesn't wait for a reply.")
  // The session is in the keychain, which is readable only while the device is unlocked.
  static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

  @Parameter(title: "Bot", description: "Leave empty to use the chat you opened last.")
  var bot: BotEntity?

  @Parameter(title: "Message", requestValueDialog: "What should it say?")
  var message: String

  @Parameter(title: "File")
  var file: IntentFile?

  static var parameterSummary: some ParameterSummary {
    Summary("Send \(\.$message) to \(\.$bot)") { \.$file }
  }

  func perform() async throws -> some IntentResult & ProvidesDialog {
    guard !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      throw $message.needsValueError()
    }
    _ = try await send(message, file: file, to: bot)
    return .result(dialog: "Sent.")
  }
}

struct SendImageToBotIntent: AppIntent {
  static let title: LocalizedStringResource = "Send Image to Bot"
  static let description = IntentDescription("Send a screenshot or photo to a bot.")
  static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

  @Parameter(
    title: "Image",
    supportedTypeIdentifiers: ["public.image"],
    requestValueDialog: "Which image?",
    inputConnectionBehavior: .connectToPreviousIntentResult
  )
  var image: IntentFile?

  @Parameter(title: "Bot", requestValueDialog: "Which bot?")
  var bot: BotEntity

  @Parameter(title: "Text")
  var text: String?

  @Parameter(title: "Send now", default: false)
  var sendNow: Bool

  static var parameterSummary: some ParameterSummary {
    Summary("Send \(\.$image) to \(\.$bot)") {
      \.$text
      \.$sendNow
    }
  }

  func perform() async throws -> some IntentResult & ProvidesDialog {
    guard let image else { throw $image.needsValueError() }
    // Shortcuts can release the screenshot's backing file while waiting for confirmation.
    let jpeg = try await shortcutJPEG(image)
    if !sendNow {
      if #available(iOS 18.0, *) {
        try await requestConfirmation(dialog: "Send this image to \(bot.name)?")
      } else {
        try await requestConfirmation()
      }
    }
    let attachment = IntentFile(data: jpeg, filename: "image.jpg", type: .jpeg)
    _ = try await send(text ?? "", file: attachment, to: bot)
    return .result(dialog: "Sent.")
  }
}

private func shortcutJPEG(_ file: IntentFile) async throws -> Data {
  if let jpeg = resizedJPEG(CGImageSourceCreateWithData(file.data as CFData, nil)) { return jpeg }
  if let url = file.fileURL {
    let accessed = url.startAccessingSecurityScopedResource()
    defer { if accessed { url.stopAccessingSecurityScopedResource() } }
    if let jpeg = resizedJPEG(CGImageSourceCreateWithURL(url as CFURL, nil)) { return jpeg }
  }
  if #available(iOS 18.0, *) {
    for type in [UTType.png, .jpeg, .heic, .image] {
      if let data = try? await file.data(contentType: type),
        let jpeg = resizedJPEG(CGImageSourceCreateWithData(data as CFData, nil))
      {
        return jpeg
      }
    }
  }
  throw MessageBotError.unreadableImage
}

private func resizedJPEG(_ source: CGImageSource?) -> Data? {
  guard let source, let thumbnail = CGImageSourceCreateThumbnailAtIndex(source, 0, [
    kCGImageSourceCreateThumbnailFromImageAlways: true,
    kCGImageSourceCreateThumbnailWithTransform: true,
    kCGImageSourceThumbnailMaxPixelSize: 1600,
  ] as CFDictionary) else { return nil }
  return UIImage(cgImage: thumbnail).jpegData(compressionQuality: 0.7)
}

/// Sends like Message Bot, then waits for the reply so Siri can read it out or a shortcut can use it.
struct AskBotIntent: AppIntent {
  static let title: LocalizedStringResource = "Ask Bot"
  static let description = IntentDescription(
    "Ask a bot and get its reply here, to show, read aloud or use in the next step.")
  static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

  @Parameter(title: "Bot", description: "Leave empty to use the chat you opened last.")
  var bot: BotEntity?

  @Parameter(title: "Message", requestValueDialog: "What should it say?")
  var message: String

  @Parameter(title: "File")
  var file: IntentFile?

  static var parameterSummary: some ParameterSummary {
    Summary("Ask \(\.$bot) \(\.$message)") { \.$file }
  }

  func perform() async throws -> some IntentResult & ReturnsValue<String> & ProvidesDialog {
    guard !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      throw $message.needsValueError()
    }
    let sent = try await send(message, file: file, to: bot)
    guard let reply = try await reply(to: sent), !reply.isEmpty else {
      return .result(value: "", dialog: "Sent. The reply will be in Rakazo.")
    }
    return .result(value: reply, dialog: "\(reply)")
  }
}

/// Starts a routine now, the way mentioning it in the composer does.
struct RunRoutineIntent: AppIntent {
  static let title: LocalizedStringResource = "Run Routine"
  static let description = IntentDescription("Start a routine now. It runs in the background.")
  static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

  @Parameter(title: "Routine")
  var routine: RoutineEntity

  func perform() async throws -> some IntentResult & ProvidesDialog {
    let session = try RakazoSession.load()
    try await session.requireConsent(["routineId": routine.routineId], spaceId: routine.spaceId)
    let _: Started = try await session.rpc(
      "routines/testRun", ["routineId": routine.routineId, "clientNonce": UUID().uuidString],
      spaceId: routine.spaceId)
    return .result(dialog: "Started.")
  }
}

/// Opens a bot's chat through the app's own link, the same route a notification opens.
struct OpenBotIntent: AppIntent {
  static let title: LocalizedStringResource = "Open Bot"
  static let description = IntentDescription("Open a bot's chat in Rakazo.")
  static let openAppWhenRun = true

  @Parameter(title: "Bot")
  var bot: BotEntity

  @MainActor
  func perform() async throws -> some IntentResult {
    await openChat(botId: bot.botId, spaceId: bot.spaceId)
    return .result()
  }
}

/// Opens a bot's chat and starts a voice call. The call request goes through
/// modules/rakazo-voice-chat, since the chat link alone must never open the microphone.
struct StartVoiceChatIntent: AppIntent {
  static let title: LocalizedStringResource = "Start Voice Chat"
  static let description = IntentDescription("Open Rakazo and start a voice call with a bot.")
  static let openAppWhenRun = true

  @Parameter(title: "Bot", description: "Leave empty to use the chat you opened last.")
  var bot: BotEntity?

  @MainActor
  func perform() async throws -> some IntentResult {
    guard let target = try await target(bot) else { throw MessageBotError.noBot }
    let botId = target.botId
    UserDefaults.standard.set(
      ["botId": botId, "at": String(Date().timeIntervalSince1970)],
      forKey: "rakazo.pending_voice_chat")
    NotificationCenter.default.post(name: Notification.Name("RakazoPendingVoiceChat"), object: nil)
    await openChat(botId: botId, spaceId: target.spaceId)
    return .result()
  }
}

/// The single record written by lib/inbox/last-bot.ts; legacy ids have no verified owner.
private struct SavedLastBot: Decodable {
  let botId: String
  let spaceId: String?
  let apiBase: String
  let userId: String
}

/// The chosen bot, or a saved bot owned by this authenticated account and server. Throws the
/// verification failure (signed out, server unreachable), so a shortcut reports what went
/// wrong; returns nil only when no bot was saved or the saved one is not this account's, which
/// ask for a chat first.
private func target(
  _ bot: BotEntity?, with snapshot: RakazoSession? = nil
) async throws -> (botId: String, spaceId: String?)? {
  if let bot { return (bot.botId, bot.spaceId) }
  let session = try snapshot ?? RakazoSession.load()
  guard
    let data = secureStoreItem("rakazo.last_bot_id")?.data(using: .utf8),
    let last = try? JSONDecoder().decode(SavedLastBot.self, from: data),
    !last.botId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
    !last.userId.isEmpty, last.apiBase == session.apiBase
  else { return nil }
  let userId = try await session.currentUserId()
  guard userId == last.userId else { return nil }
  let current = try RakazoSession.load()
  guard current.token == session.token, current.apiBase == session.apiBase else { return nil }
  return (last.botId, last.spaceId)
}

@MainActor
private func openChat(botId: String, spaceId: String?) async {
  var link = URLComponents(string: "rakazo://thread")
  link?.queryItems = [URLQueryItem(name: "botId", value: botId)]
  if let spaceId { link?.queryItems?.append(URLQueryItem(name: "spaceId", value: spaceId)) }
  if let url = link?.url { await UIApplication.shared.open(url) }
}

private struct Delivery {
  let session: RakazoSession
  let botId: String
  let spaceId: String?
  let runId: String
}

/// Sends with the app's own session and the same procedures as the composer, so the bot runs it
/// as a message the user sent. Without a chosen bot it goes to the one whose chat was opened last.
private func send(_ message: String, file: IntentFile?, to bot: BotEntity?) async throws -> Delivery {
  let session = try RakazoSession.load()
  guard let target = try await target(bot, with: session) else { throw MessageBotError.noBot }
  return try await send(message, file: file, to: target, with: session, timeout: 60)
}

private func send(
  _ message: String, file: IntentFile?, to target: (botId: String, spaceId: String?),
  with session: RakazoSession, timeout: TimeInterval
) async throws -> Delivery {
  let botId = target.botId
  let spaceId = target.spaceId ?? session.selectedSpaceId
  try await session.requireConsent(["botId": botId], spaceId: spaceId, timeout: timeout)
  var input: [String: Any] = [
    "botId": botId,
    "text": message.trimmingCharacters(in: .whitespacesAndNewlines),
    "clientNonce": UUID().uuidString,
  ]
  if let file {
    let artifact: Artifact = try await session.rpc(
      "artifacts/create",
      [
        "botId": botId,
        "name": file.filename,
        "mimeType": file.type?.preferredMIMEType ?? "application/octet-stream",
        "contentBase64": file.data.base64EncodedString(),
      ],
      spaceId: spaceId)
    input["artifactIds"] = [artifact.id]
    input["imageHandling"] = "confirm"
  }
  let sent: Sent = try await session.rpc(
    "threads/send", input, spaceId: spaceId, timeout: timeout)
  return Delivery(session: session, botId: botId, spaceId: spaceId, runId: sent.runId)
}

/// A voice message goes to the bot whose chat was opened last; its reply arrives as a notification.
/// The bot and session are read now, while unlocked. Its island waits on the send, so a lost
/// connection gives up sooner than a typed message would.
func lastBotSender() async throws -> (String) async throws -> Void {
  let session = try RakazoSession.load()
  guard let target = try await target(nil, with: session) else { throw MessageBotError.noBot }
  return { message in
    _ = try await send(message, file: nil, to: target, with: session, timeout: 15)
  }
}

/// The bot's text for the run, once it finishes or stops to wait for the user; nil if it is still
/// working after about half a minute, which is as long as Siri waits comfortably.
private func reply(to sent: Delivery) async throws -> String? {
  guard try await sent.session.waitForReply(runId: sent.runId, botId: sent.botId, spaceId: sent.spaceId)
  else { return nil }
  let thread: ThreadSnapshot
  do {
    thread = try await sent.session.rpc(
      "threads/get", ["botId": sent.botId], spaceId: sent.spaceId, timeout: 5)
  } catch let error as URLError {
    if error.code == .cancelled { throw error }
    return nil
  }
  if thread.run?.id == sent.runId, thread.run?.status == "failed" {
    throw MessageBotError.server(nil)
  }
  let text = thread.messages
    .filter { $0.runId == sent.runId && $0.role == "bot" }
    .flatMap(\.blocks).compactMap(\.text).joined(separator: "\n\n")
  if text.isEmpty, thread.activeRuns?.contains(where: { $0.id == sent.runId }) == true {
    throw MessageBotError.needsYou
  }
  let options = AttributedString.MarkdownParsingOptions(
    interpretedSyntax: .inlineOnlyPreservingWhitespace)
  return (try? AttributedString(markdown: text, options: options)).map { String($0.characters) }
    ?? text
}

/// Puts the actions in Shortcuts, Spotlight and the Action button without the user building one.
struct RakazoShortcuts: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: MessageBotIntent(),
      phrases: ["Send a message with \(.applicationName)"],
      shortTitle: "Message Bot",
      systemImageName: "bubble.left")
    AppShortcut(
      intent: SendImageToBotIntent(),
      phrases: ["Send an image in \(.applicationName)"],
      shortTitle: "Send Image to Bot",
      systemImageName: "photo")
    AppShortcut(
      intent: AskBotIntent(),
      phrases: ["Ask a question in \(.applicationName)"],
      shortTitle: "Ask Bot",
      systemImageName: "bubble.left.and.text.bubble.right")
    AppShortcut(
      intent: RunRoutineIntent(),
      phrases: ["Run a routine in \(.applicationName)"],
      shortTitle: "Run Routine",
      systemImageName: "play")
    AppShortcut(
      intent: OpenBotIntent(),
      phrases: ["Open a bot in \(.applicationName)"],
      shortTitle: "Open Bot",
      systemImageName: "arrow.up.forward.app")
    AppShortcut(
      intent: StartVoiceChatIntent(),
      phrases: ["Start a voice chat in \(.applicationName)"],
      shortTitle: "Start Voice Chat",
      systemImageName: "waveform")
    AppShortcut(
      intent: RecordVoiceMessageIntent(),
      phrases: ["Record a message in \(.applicationName)"],
      shortTitle: "Record Message",
      systemImageName: "mic")
  }
}

struct BotEntity: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Bot"
  static let defaultQuery = BotQuery()

  /// The Space travels with the bot, so a saved shortcut keeps working after the app switches Space.
  var id: String { "\(spaceId)/\(botId)" }
  let botId: String
  let spaceId: String
  let name: String

  var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)") }
}

/// Looks entities up Space by Space, since each id starts with its Space.
private func findEntities<Entity: AppEntity>(
  _ identifiers: [String],
  in list: (String, RakazoSession) async throws -> [Entity]
) async throws -> [Entity] where Entity.ID == String {
  let session = try RakazoSession.load()
  var found: [Entity] = []
  for spaceId in Set(identifiers.compactMap { $0.split(separator: "/").first.map(String.init) }) {
    found += try await list(spaceId, session).filter { identifiers.contains($0.id) }
  }
  return found
}

struct BotQuery: EntityQuery {
  func entities(for identifiers: [String]) async throws -> [BotEntity] {
    try await findEntities(identifiers) { try await bots(in: $0, session: $1) }
  }

  func suggestedEntities() async throws -> [BotEntity] {
    let session = try RakazoSession.load()
    return try await bots(in: session.selectedSpaceId, session: session)
  }

  private func bots(in spaceId: String?, session: RakazoSession) async throws -> [BotEntity] {
    let navigation: SpaceNavigation = try await session.rpc("spaces/list", [:], spaceId: spaceId)
    return navigation.current.bots.map {
      BotEntity(botId: $0.id, spaceId: navigation.current.id, name: $0.name)
    }
  }
}

struct RoutineEntity: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Routine"
  static let defaultQuery = RoutineQuery()

  var id: String { "\(spaceId)/\(routineId)" }
  let routineId: String
  let spaceId: String
  let name: String

  var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)") }
}

struct RoutineQuery: EntityQuery {
  func entities(for identifiers: [String]) async throws -> [RoutineEntity] {
    try await findEntities(identifiers) { try await routines(in: $0, session: $1) }
  }

  func suggestedEntities() async throws -> [RoutineEntity] {
    let session = try RakazoSession.load()
    return try await routines(in: session.selectedSpaceId, session: session)
  }

  private func routines(in spaceId: String?, session: RakazoSession) async throws -> [RoutineEntity] {
    let navigation: SpaceNavigation = try await session.rpc("spaces/list", [:], spaceId: spaceId)
    let botIds = navigation.current.bots.prefix(100).map(\.id)
    guard !botIds.isEmpty else { return [] }
    let lists: [BotRoutines] = try await session.rpc(
      "routines/listForMentions", ["botIds": Array(botIds)], spaceId: navigation.current.id)
    return lists.flatMap(\.routines).map {
      RoutineEntity(routineId: $0.id, spaceId: navigation.current.id, name: $0.name)
    }
  }
}

/// Never forward a session or proxy credential to a redirect destination.
private final class RejectRedirects: NSObject, URLSessionTaskDelegate {
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}

struct RakazoSession {
  private static let transport = URLSession(
    configuration: .ephemeral, delegate: RejectRedirects(), delegateQueue: nil)

  let apiBase: String
  let token: String
  let selectedSpaceId: String?
  let headers: [String: String]

  // The keys lib/api/session.ts, lib/api/server-config.ts and lib/api/api.ts keep in expo-secure-store.
  static func load() throws -> RakazoSession {
    guard let token = secureStoreItem("rakazo.session_token"), !token.isEmpty else {
      throw MessageBotError.signedOut
    }
    let fallback = Bundle.main.object(forInfoDictionaryKey: "RakazoDefaultApiBase") as? String
    guard let apiBase = secureStoreItem("rakazo.api_base") ?? fallback else {
      throw MessageBotError.signedOut
    }
    let space = secureStoreItem("rakazo.space_id")
    return RakazoSession(
      apiBase: apiBase.hasSuffix("/") ? String(apiBase.dropLast()) : apiBase,
      token: token,
      selectedSpaceId: space?.isEmpty == false ? space : nil,
      headers: serverHeaders(for: apiBase))
  }

  /// The headers lib/api/server-headers.ts saved for this server, such as an access proxy's.
  private static func serverHeaders(for apiBase: String) -> [String: String] {
    guard let stored = secureStoreItem("rakazo.server_headers")?.data(using: .utf8),
      let saved = try? JSONDecoder().decode(SavedHeaders.self, from: stored),
      saved.apiBase == apiBase
    else { return [:] }
    return saved.headers
  }

  /// Verify the account using this exact server and bearer before using a saved shortcut.
  func currentUserId() async throws -> String {
    let (status, data) = try await get("/api/auth/get-session", timeout: 5)
    guard (200..<300).contains(status) else { throw MessageBotError.server(nil) }
    // An expired bearer can answer 200 with no user; that is a sign-in prompt, not a retry.
    guard let userId = try? JSONDecoder().decode(SessionIdentity.self, from: data).user.id,
      !userId.isEmpty
    else { throw MessageBotError.signedOut }
    return userId
  }

  /// Reads one of the server's plain HTTP routes, answering its status and body.
  func get(_ path: String, timeout: TimeInterval) async throws -> (Int, Data) {
    guard let url = URL(string: "\(apiBase)\(path)") else { throw MessageBotError.signedOut }
    var request = URLRequest(url: url, timeoutInterval: timeout)
    for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
    request.setValue("rakazo://", forHTTPHeaderField: "origin")
    request.setValue("Bearer \(token)", forHTTPHeaderField: "authorization")
    let (data, response) = try await Self.transport.data(for: request)
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    if status == 401 { throw MessageBotError.signedOut }
    return (status, data)
  }

  /// The app asks before AI first sees the user's data; an action from here cannot ask.
  func requireConsent(
    _ target: [String: String], uses: [String] = ["model", "memory"], spaceId: String?,
    timeout: TimeInterval = 60
  ) async throws {
    var input: [String: Any] = target
    input["uses"] = uses
    let consent: ConsentStatus = try await rpc(
      "aiConsent/status", input, spaceId: spaceId, timeout: timeout)
    guard consent.recipients.allSatisfy({ $0.allowed || !uses.contains($0.use) }) else {
      throw MessageBotError.consentRequired
    }
  }

  /// Uses the same replayable SSE feed as the mobile chat, including a reply that finished
  /// before this subscription opened.
  func waitForReply(runId: String, botId: String, spaceId: String?) async throws -> Bool {
    do {
      return try await waitForThreadEvent(["botId": botId], after: 0, spaceId: spaceId, timeout: 28) {
        $0.runId == runId && ["run.completed", "run.failed", "run.cancelled", "run.waiting_input",
          "computer.takeover.requested"].contains($0.type)
      }
    } catch let error as URLError where error.code != .cancelled {
      // The message was sent; a dropped stream leaves its reply in the app.
      return false
    }
  }

  /// Follows a chat's events after `cursor` until one matches. False when the deadline, which
  /// also bounds an idle stream, passes first; a stream that drops before it throws.
  func waitForThreadEvent(
    _ target: [String: String], after cursor: Int, spaceId: String?, timeout: TimeInterval,
    matching matches: (ThreadEventSummary) -> Bool
  ) async throws -> Bool {
    var input: [String: Any] = target
    input["cursor"] = cursor
    var request = try request("threads/subscribe", input, spaceId: spaceId, timeout: timeout)
    request.setValue("text/event-stream", forHTTPHeaderField: "accept")
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForResource = timeout
    let stream = URLSession(configuration: config, delegate: RejectRedirects(), delegateQueue: nil)
    defer { stream.invalidateAndCancel() }
    do {
      let (bytes, response) = try await stream.bytes(for: request)
      if let status = (response as? HTTPURLResponse)?.statusCode, status == 403 || status == 404 {
        throw MessageBotError.rejected(status: status, message: nil)
      }
      try checkResponse(response)
      var frame = Data()
      var previousLf = false
      var discardingFrame = false
      // AsyncBytes.lines omits empty lines, so split SSE frames on bytes instead.
      for try await byte in bytes {
        if byte == 13 { continue }
        if byte == 10 && previousLf {
          previousLf = false
          if discardingFrame {
            discardingFrame = false
            continue
          }
          let payload = String(decoding: frame, as: UTF8.self).split(separator: "\n")
            .filter { $0.hasPrefix("data:") }
            .map { $0.dropFirst(5).trimmingCharacters(in: .whitespaces) }
            .joined(separator: "\n")
          frame.removeAll(keepingCapacity: true)
          guard let data = payload.data(using: .utf8),
            let event = try? JSONDecoder().decode(Envelope<ThreadEventSummary>.self, from: data).json
          else { continue }
          if matches(event) { return true }
        } else {
          previousLf = byte == 10
          guard !discardingFrame else { continue }
          frame.append(byte)
          if frame.count > 1_048_576 {
            frame.removeAll(keepingCapacity: true)
            discardingFrame = true
          }
        }
      }
    } catch let error as URLError where error.code == .timedOut {
      return false
    }
    try Task.checkCancellation()
    throw URLError(.networkConnectionLost)
  }

  private func request(
    _ procedure: String, _ input: [String: Any], spaceId: String?, timeout: TimeInterval
  ) throws -> URLRequest {
    try request(path: "/rpc/\(procedure)", body: ["json": input], spaceId: spaceId, timeout: timeout)
  }

  private func request(
    path: String, body: [String: Any]?, spaceId: String?, timeout: TimeInterval
  ) throws -> URLRequest {
    guard let url = URL(string: "\(apiBase)\(path)") else {
      throw MessageBotError.signedOut
    }
    var request = URLRequest(url: url, timeoutInterval: timeout)
    for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
    if let body {
      request.httpMethod = "POST"
      request.setValue("application/json", forHTTPHeaderField: "content-type")
      request.httpBody = try JSONSerialization.data(withJSONObject: body)
    }
    request.setValue("rakazo://", forHTTPHeaderField: "origin")
    request.setValue("Bearer \(token)", forHTTPHeaderField: "authorization")
    if let spaceId { request.setValue(spaceId, forHTTPHeaderField: "x-rakazo-space-id") }
    return request
  }

  /// Validate the roster copy without downloading the same image again.
  func canReadAvatar(spaceId: String, bot: String, version: String) async throws -> Bool {
    guard [spaceId, bot].allSatisfy({ id in
      !id.isEmpty && id.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }
    }) else { return false }
    var check = try request(path: "/api/v1/bot-avatars/\(spaceId)/\(bot)/\(version)",
      body: nil, spaceId: spaceId, timeout: 8)
    check.cachePolicy = .reloadIgnoringLocalCacheData
    check.setValue("\"\(version)\"", forHTTPHeaderField: "If-None-Match")
    let (_, response) = try await Self.transport.data(for: check)
    return (response as? HTTPURLResponse)?.statusCode == 304
  }

  /// Posts JSON to one of the server's plain HTTP routes, answering its status and body.
  func post(
    _ path: String, _ body: [String: Any], spaceId: String?, timeout: TimeInterval
  ) async throws -> (Int, Data) {
    let request = try request(path: path, body: body, spaceId: spaceId, timeout: timeout)
    let (data, response) = try await Self.transport.data(for: request)
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    if status == 401 { throw MessageBotError.signedOut }
    return (status, data)
  }

  private func checkResponse(_ response: URLResponse) throws {
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    if status == 401 { throw MessageBotError.signedOut }
    guard (200..<300).contains(status) else { throw MessageBotError.server(nil) }
  }

  /// Calls an oRPC procedure the way lib/api/api.ts does.
  func rpc<Output: Decodable>(
    _ procedure: String, _ input: [String: Any], spaceId: String?, timeout: TimeInterval = 60
  ) async throws -> Output {
    let request = try request(procedure, input, spaceId: spaceId, timeout: timeout)
    let (data, response) = try await Self.transport.data(for: request)
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    if status == 401 { throw MessageBotError.signedOut }
    guard (200..<300).contains(status) else {
      let error = try? JSONDecoder().decode(Envelope<ServerError>.self, from: data)
      if (400..<500).contains(status), status != 408 {
        throw MessageBotError.rejected(status: status, message: error?.json.message)
      }
      throw MessageBotError.server(error?.json.message)
    }
    return try JSONDecoder().decode(Envelope<Output>.self, from: data).json
  }
}

/// Reads an item the way expo-secure-store writes it: service "app:no-auth" ("app" before the
/// library split items by authentication), with the key as the account.
private func secureStoreItem(_ key: String) -> String? {
  for service in ["app:no-auth", "app"] {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: Data(key.utf8),
      kSecMatchLimit as String: kSecMatchLimitOne,
      kSecReturnData as String: true,
    ]
    var result: AnyObject?
    if SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
      let data = result as? Data
    {
      return String(data: data, encoding: .utf8)
    }
  }
  return nil
}

enum MessageBotError: Error, CustomLocalizedStringResourceConvertible {
  case signedOut
  case noBot
  case needsYou
  case consentRequired
  case unreadableImage
  case server(String?)
  case rejected(status: Int, message: String?)

  var localizedStringResource: LocalizedStringResource {
    switch self {
    case .signedOut: "Sign in to Rakazo first."
    case .noBot: "Open a chat in Rakazo first."
    case .needsYou: "It needs you in Rakazo."
    case .consentRequired: "Review AI data sharing in Account settings before continuing."
    case .unreadableImage: "Choose a screenshot or photo."
    case .server(let message?), .rejected(_, let message?): "\(message)"
    case .server(nil), .rejected(_, nil): "Something went wrong. Try again."
    }
  }
}

private struct SessionIdentity: Decodable {
  struct User: Decodable { let id: String }
  let user: User
}

private struct SavedHeaders: Decodable {
  let apiBase: String
  let headers: [String: String]
}
private struct Envelope<Value: Decodable>: Decodable { let json: Value }
private struct ServerError: Decodable { let message: String? }
private struct Sent: Decodable { let runId: String }
private struct Started: Decodable {}
private struct Artifact: Decodable { let id: String }
private struct BotRoutines: Decodable {
  struct Routine: Decodable {
    let id: String
    let name: String
  }
  let routines: [Routine]
}
struct ThreadEventSummary: Decodable {
  let seq: Int?
  let runId: String?
  let type: String
}
private struct ThreadSnapshot: Decodable {
  struct Run: Decodable {
    let id: String
    let status: String
  }
  struct Message: Decodable {
    struct Block: Decodable { let text: String? }
    let role: String
    let runId: String?
    let blocks: [Block]
  }
  let messages: [Message]
  let run: Run?
  let activeRuns: [Run]?
}
private struct ConsentStatus: Decodable {
  struct Recipient: Decodable {
    let use: String
    let allowed: Bool
  }
  let recipients: [Recipient]
}
private struct SpaceNavigation: Decodable {
  struct Current: Decodable {
    let id: String
    let bots: [Bot]
  }
  struct Bot: Decodable {
    let id: String
    let name: String
  }
  let current: Current
}
