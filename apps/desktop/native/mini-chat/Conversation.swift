import SwiftUI

enum Stage {
  case hidden, preview, reply, chat
  var width: CGFloat {
    switch self {
    case .hidden: 42
    case .preview: 316
    case .reply: 334
    case .chat: 354
    }
  }
  var height: CGFloat {
    switch self {
    case .hidden: 20
    case .preview: 78
    case .reply: 126
    case .chat: 500
    }
  }
  var subscribed: Bool { self == .chat || self == .reply }
}

struct Draft {
  var text = ""
  var nonce: String?
  var error: String?
  var pending: Bool { nonce != nil && error == nil }
  var input: String { pending ? "" : text }
  var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
  static let limit = 32_000
  var canSubmit: Bool { !pending && (1...Self.limit).contains(trimmed.utf16.count) }
}

// The subscription and the send receipt can arrive in either order. Until
// the receipt identifies the row, only coalesce a new, matching own message.
private struct Submission {
  let nonce: String
  let text: String
  let afterSeq: Int
  var seq: Int?

  var local: Message { Message(id: "sending-" + nonce, text: text, outgoing: true) }

  func row(in thread: Transcript) -> Message? {
    thread.messages.first { message in
      guard message.outgoing, let number = message.seq else { return false }
      if let seq { return number == seq }
      return number > afterSeq && message.images == nil && message.text == text
    }
  }
}

struct TranscriptRows {
  var messages: [Message]
  var sendingID: String?
  var awaitingEcho = false
}

struct Departure {
  let nonce: String
  let text: String
  let preview: Message?
  let wasRunning: Bool
  let start = Date.now
}

@MainActor @Observable
final class Conversation {
  let session: String
  let swipe = PanelSwipe()
  private(set) var bots: [Bot]
  private(set) var labels: Labels
  private(set) var index = 0
  var active: Bot { bots[index] }
  private(set) var stage = Stage.hidden
  private(set) var thread: Transcript?
  // Only the live thread can own the composer, pagination or a read receipt.
  private var recent: [Transcript] = []
  private var images: [(key: ImageKey, source: String)] = []
  @ObservationIgnored private var imageQueue: [ImageKey] = []
  private var summaryHeights: [ConversationKey: CGFloat] = [:]
  private var awaitingPreview = false
  var availableHeight = Stage.chat.height
  var panelHeight: CGFloat { min(availableHeight, Stage.chat.height) }
  var skipsPreview: Bool {
    (summaryHeights[active.key] ?? 0) > MenuFlight.previewLimit(in: panelHeight)
      && separateNotice(for: active) == nil
  }

  // A notification can use the full viewport without opening a live thread,
  // exposing an unsent draft or sending a read receipt.
  var presentationStage: Stage {
    if stage == .preview && awaitingPreview { return .hidden }
    return (stage == .preview || stage == .reply) && skipsPreview ? .chat : stage
  }
  private(set) var error: String?
  private(set) var loadingOlder = false
  private(set) var olderError: String?
  private(set) var focusRequest = 0
  private var drafts: [ConversationKey: Draft] = [:]
  private var submissions: [ConversationKey: [Submission]] = [:]
  private(set) var departure: Departure?
  private var timeout: Task<Void, Never>?
  private var focusAfterLoad = false
  private var lastRead: Int?
  private var alert: (key: ConversationKey, text: String)?
  private let emit: (Action) -> Void
  var onStageChange: ((Stage) -> Void)?
  var onReturnToTray: (() -> Void)?

  init(session: String, bots: [Bot], labels: Labels, emit: @escaping (Action) -> Void) {
    self.session = session
    self.bots = bots
    self.labels = labels
    self.emit = emit
  }

  var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
  var motion: Animation? { reduceMotion ? nil : .spring(duration: 0.4, bounce: 0.11) }
  var flight: MenuFlight {
    var pose = swipe.flight ?? MenuFlight(stage: presentationStage)
    pose.chatHeight = panelHeight
    let limit = MenuFlight.previewLimit(in: panelHeight)
    let slot = max(0, min(swipe.position, CGFloat(bots.count - 1)))
    let left = Int(slot)
    let right = min(left + 1, bots.count - 1)
    let a = min(summaryHeights[bots[left].key] ?? Stage.preview.height, limit)
    let b = min(summaryHeights[bots[right].key] ?? Stage.preview.height, limit)
    // Make room for the taller bubble as it enters, and keep that room
    // until most of it has left the page on the reverse swipe.
    let t = slot - CGFloat(left)
    let amount: CGFloat = b > a ? 1 - pow(1 - t, 3) : pow(t, 3)
    pose.extraHeight = max(0, a + (b - a) * amount - Stage.preview.height)
    return pose
  }

  func measureSummary(_ height: CGFloat, for key: ConversationKey, loaded: Bool = true) {
    guard bots.contains(where: { $0.key == key }) else { return }
    let tall = height > MenuFlight.previewLimit(in: panelHeight)
    let reveal = awaitingPreview && key == active.key && (loaded || tall)
    guard summaryHeights[key] != height || reveal else { return }
    let was = presentationStage
    let opening = reveal || (key == active.key && tall && was != .chat)
    let animation = opening ? MenuFlight.openMotion : Animation.smooth(duration: 0.18)
    withAnimation(reduceMotion ? nil : animation) {
      summaryHeights[key] = height
      if reveal { awaitingPreview = false }
    }
    if was != presentationStage { onStageChange?(stage) }
  }

  func previewMessage(for bot: Bot) -> Message? {
    if bot.key == active.key, let departure { return departure.preview }
    guard let page = page(for: bot) else { return nil }
    return rows(for: page).messages.last
  }

  func preview(for bot: Bot) -> String {
    let page = page(for: bot)
    if let message = previewMessage(for: bot) { return message.text }
    if let alert, alert.key == bot.key { return alert.text }
    return page == nil ? (bot.preview ?? "") : ""
  }

  func separateNotice(for bot: Bot) -> String? {
    guard let alert, alert.key == bot.key, let page = page(for: bot),
      page.separateNotice == true, !page.messages.isEmpty
    else { return nil }
    return alert.text
  }

  func page(for bot: Bot) -> Transcript? {
    if let thread, thread.key == bot.key { return thread }
    return recent.first { $0.key == bot.key }
  }

  private func remember(_ page: Transcript) {
    recent.removeAll { $0.botId == page.botId }
    recent.insert(page, at: 0)
    if recent.count > 8 { recent.removeLast() }
  }

  func preload(_ update: Transcript) {
    guard stage != .hidden, !update.canSend, update.displayedSeq == nil,
      thread?.botId != update.botId,
      let slot = bots.firstIndex(where: { $0.key == update.key })
    else { return }
    if stage == .preview {
      guard slot == index else { return }
    } else {
      guard abs(slot - index) <= 1, !recent.contains(where: { $0.key == update.key }) else {
        return
      }
    }
    remember(update)
    if stage == .preview { pruneImageQueue() }
  }

  func roster(_ list: [Bot], labels: Labels) {
    self.labels = labels
    let selected = active.key
    let known = Dictionary(uniqueKeysWithValues: list.map { ($0.id, $0) })
    func matches(_ key: ConversationKey) -> Bool { known[key.bot]?.key == key }
    if !matches(selected) { dismiss() }
    drafts = drafts.filter { matches($0.key) }
    submissions = submissions.filter { matches($0.key) }
    summaryHeights = summaryHeights.filter { matches($0.key) }
    images.removeAll { !matches($0.key.conversation) }
    recent.removeAll { page in
      guard matches(page.key) else { return true }
      let prior = bots.first { $0.id == page.botId }
      return prior?.preview != known[page.botId]?.preview
        || prior?.updatedAt != known[page.botId]?.updatedAt
    }
    guard !list.isEmpty else { return }
    let changed = list.map(\.id) != bots.map(\.id)
    bots = list
    if changed {
      index = list.firstIndex { $0.id == selected.bot } ?? 0
      swipe.settle(at: index)
    }
  }

  func notify(botId: String, threadId: String, text: String) {
    guard stage == .hidden || (stage == .preview && botId == active.id),
      let bot = bots.first(where: { $0.id == botId && $0.threadId == threadId })
    else { return }
    if stage == .hidden { awaitingPreview = true }
    alert = (bot.key, text)
    present(.preview, bot: bot)
  }

  func hoverPreview() {
    // Both sizes can offer a reply without acknowledging the conversation.
    guard stage == .preview, !awaitingPreview else { return }
    present(.reply)
  }

  func present(_ next: Stage, bot: Bot? = nil, focus: Bool = false) {
    let key = bot?.key ?? active.key
    guard let slot = bots.firstIndex(where: { $0.key == key }) else { return }
    timeout?.cancel()
    if next != .preview { awaitingPreview = false }
    let changed = slot != index
    if changed || next != .chat { finishSend() }
    let select = next.subscribed && (!stage.subscribed || changed)
    if next == .preview {
      // An alert can precede the roster change that invalidates the old page.
      recent.removeAll()
    }
    if select || !next.subscribed { imageQueue.removeAll() }
    if changed && stage.subscribed && next.subscribed, let thread {
      remember(thread)
    }
    if select || next == .preview {
      thread = nil
      error = nil
      loadingOlder = false
      olderError = nil
      lastRead = nil
    }
    if next == .hidden || (changed && next != .preview) { alert = nil }
    // A notification may address another bot while the strip is hidden.
    // Center its slot before starting the dissolve at the menu item.
    func center() {
      index = slot
      swipe.settle(at: slot)
    }
    let centerFirst = changed && !stage.subscribed
    if centerFirst {
      var placement = Transaction(animation: nil)
      placement.disablesAnimations = true
      withTransaction(placement, center)
    }
    let animation: Animation
    if next == .hidden {
      animation = .smooth(duration: flight.remainingCloseTime)
    } else if stage == .chat && next == .reply {
      animation = .smooth(duration: MenuFlight.closeTime)
    } else if next == .chat && stage != .chat {
      animation = MenuFlight.openMotion
    } else {
      animation = .spring(duration: 0.32, bounce: 0.06)
    }
    withAnimation(reduceMotion ? nil : animation) {
      // Keep the drag pose until its destination is installed. Releasing it
      // first would briefly restore the stage where the gesture began.
      stage = next
      if !centerFirst { center() }
    }
    if next == .hidden {
      // Reopening the same conversation must not replace a whole transcript
      // with a one-line excerpt while the new subscription is starting.
      recent = error == nil ? page(for: active).map { [$0] } ?? [] : []
      thread = nil
      images.removeAll()
    }
    if select { requestThread() }
    if next == .hidden { emit(Action(type: .close, session: session)) }
    focusAfterLoad = focus && thread == nil
    if focus && !focusAfterLoad { focusRequest += 1 }
    if next == .preview {
      timeout = Task { [weak self] in
        // A notification can contain only an excerpt. Prefer the measured
        // first snapshot, but still show the alert if that read stalls.
        let fallback = Duration.milliseconds(420)
        try? await Task.sleep(for: fallback)
        guard !Task.isCancelled else { return }
        if let self, self.awaitingPreview {
          withAnimation(self.reduceMotion ? nil : MenuFlight.openMotion) {
            self.awaitingPreview = false
          }
          self.onStageChange?(self.stage)
        }
        try? await Task.sleep(for: .seconds(6) - fallback)
        if !Task.isCancelled { self?.dismiss() }
      }
    }
    onStageChange?(next)
  }

  func toggle() {
    present(stage == .chat ? .hidden : .chat)
  }

  func dismiss() {
    if stage != .hidden { present(.hidden) }
  }

  func open() {
    emit(Action(type: .open, session: session, botId: active.id, threadId: active.threadId))
    dismiss()
  }

  func requestThread() {
    guard stage.subscribed else { return }
    error = nil
    emit(Action(type: .select, session: session, botId: active.id, threadId: active.threadId))
  }

  func receive(_ update: Transcript) {
    guard stage.subscribed, active.key == update.key
    else { return }
    if thread == nil { recent.removeAll { $0.key == update.key } }
    thread = update
    reconcile(update.key)
    pruneImageQueue()
    if focusAfterLoad {
      focusRequest += 1
      focusAfterLoad = false
    }
    error = nil
    loadingOlder = false
  }

  func older(_ snapshot: Transcript) {
    guard stage == .chat, thread?.key == snapshot.key, snapshot.hasMore, !loadingOlder else {
      return
    }
    loadingOlder = true
    olderError = nil
    emit(Action(type: .older, session: session, botId: active.id, threadId: snapshot.threadId))
  }

  func source(for key: ImageKey) -> String? {
    images.first { $0.key == key }?.source
  }

  var imagePage: Transcript? {
    stage == .preview ? page(for: active) : thread
  }

  private func allowsImage(_ key: ImageKey) -> Bool {
    guard let page = imagePage else { return false }
    return (stage == .chat || page.messages.last?.id == key.messageId) && page.contains(key)
  }

  private func pruneImageQueue() {
    let first = imageQueue.first
    imageQueue.removeAll { !allowsImage($0) }
    if first != imageQueue.first { loadNextImage() }
  }

  func displayImage(_ key: ImageKey, visible: Bool) {
    guard visible else {
      if imageQueue.first != key { imageQueue.removeAll { $0 == key } }
      return
    }
    guard allowsImage(key), source(for: key) == nil,
      !imageQueue.contains(key)
    else { return }
    imageQueue.append(key)
    if imageQueue.count == 1 { loadNextImage() }
  }

  // Only one large payload may be crossing the native pipe at a time.
  private func loadNextImage() {
    guard let key = imageQueue.first else { return }
    emit(
      Action(
        type: .image, session: session, botId: key.botId, threadId: key.threadId,
        messageId: key.messageId, artifactId: key.artifactId))
  }

  func receiveImage(_ key: ImageKey, data: String?) {
    guard imageQueue.first == key else { return }
    imageQueue.removeFirst()
    guard allowsImage(key) else {
      loadNextImage()
      return
    }
    images.insert((key, data ?? ""), at: 0)
    while images.count > 20 || images.reduce(0, { $0 + $1.source.utf8.count }) > 18 * 1024 * 1024 {
      images.removeLast()
    }
    loadNextImage()
  }

  func read(_ snapshot: Transcript) {
    guard stage == .chat, thread?.key == snapshot.key, let seq = snapshot.displayedSeq,
      thread?.displayedSeq == seq, seq > (lastRead ?? -1)
    else { return }
    lastRead = seq
    emit(
      Action(
        type: .read, session: session, botId: snapshot.botId, threadId: snapshot.threadId,
        displayedSeq: seq))
  }

  func draft(_ key: ConversationKey) -> Draft { drafts[key] ?? Draft() }

  // A field editor can commit marked text after its owner has switched chats.
  func binding(_ key: ConversationKey) -> Binding<String> {
    Binding(
      get: { self.draft(key).input },
      set: { text in
        let previous = self.draft(key)
        guard !previous.pending, previous.text != text,
          self.bots.contains(where: { $0.key == key })
        else {
          return
        }
        self.drafts[key] = Draft(text: text)
      })
  }

  // Local rows affect presentation only. Pagination, reads and permissions
  // always use the unmodified subscription snapshot.
  func rows(for page: Transcript) -> TranscriptRows {
    var rows = TranscriptRows(messages: page.messages)
    guard let sends = submissions[page.key] else { return rows }
    for send in sends {
      let saved = send.row(in: page)
      if saved == nil { rows.messages.append(send.local) }
      if departure?.nonce == send.nonce {
        rows.sendingID = saved?.id ?? send.local.id
      }
      rows.awaitingEcho = saved == nil
    }
    return rows
  }

  private func reconcile(_ key: ConversationKey) {
    guard let thread, thread.key == key, let seq = thread.displayedSeq else { return }
    submissions[key]?.removeAll { send in
      guard let accepted = send.seq else { return false }
      return send.nonce != departure?.nonce && accepted <= seq
    }
  }

  func finishSend() {
    guard departure != nil else { return }
    departure = nil
    reconcile(active.key)
  }

  func send(_ key: ConversationKey) {
    let draft = draft(key)
    guard stage.subscribed, active.key == key, let thread, key == thread.key, thread.canSend,
      error == nil, draft.canSubmit
    else { return }
    let nonce = draft.nonce ?? UUID().uuidString
    finishSend()
    let text = draft.trimmed
    let floor = max(thread.displayedSeq ?? -1, submissions[key]?.last?.seq ?? -1)
    if !reduceMotion {
      departure = Departure(
        nonce: nonce, text: text, preview: previewMessage(for: active), wasRunning: thread.running)
    }
    submissions[key, default: []].append(
      Submission(nonce: nonce, text: text, afterSeq: floor))
    drafts[key] = Draft(text: draft.text, nonce: nonce)
    if stage == .reply { present(.chat) }
    emit(
      Action(
        type: .send, session: session, botId: key.bot, threadId: key.thread,
        text: text, nonce: nonce))
  }

  func result(
    botId: String, nonce: String?, error message: String?, older: Bool = false, seq: Int? = nil
  ) {
    if let nonce {
      guard let key = drafts.first(where: { $0.key.bot == botId && $0.value.nonce == nonce })?.key,
        let index = submissions[key]?.firstIndex(where: { $0.nonce == nonce })
      else {
        return
      }
      if let message {
        submissions[key]?.remove(at: index)
        if departure?.nonce == nonce { finishSend() }
        drafts[key]?.error = message
      } else if let seq {
        submissions[key]?[index].seq = seq
        reconcile(key)
        drafts[key] = nil
        if stage == .chat && key == thread?.key { focusRequest += 1 }
      }
    } else if active.id == botId && stage.subscribed {
      loadingOlder = false
      if older { olderError = message } else { error = message }
    }
  }
}
