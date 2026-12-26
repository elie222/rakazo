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

struct DraftKey: Hashable {
  let bot, thread: String
}

struct Draft {
  var text = ""
  var nonce: String?
  var error: String?
  var pending: Bool { nonce != nil && error == nil }
  var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
  static let limit = 32_000
  var canSubmit: Bool { !pending && (1...Self.limit).contains(trimmed.utf16.count) }
}

@MainActor @Observable
final class Conversation {
  let session: String
  let swipe = PanelSwipe()
  private(set) var bots: [Bot]
  private(set) var labels: Labels
  private(set) var active: Bot
  private(set) var stage = Stage.hidden
  private(set) var thread: Transcript?
  // Only the live thread can own the composer, pagination or a read receipt.
  private var recent: [Transcript] = []
  private var images: [(key: ImageKey, source: String)] = []
  @ObservationIgnored private var imageQueue: [ImageKey] = []
  private var summaryHeights: [String: CGFloat] = [:]
  var availableHeight: CGFloat = 600
  private(set) var error: String?
  private(set) var loadingOlder = false
  private(set) var olderError: String?
  private(set) var focusRequest = 0
  private var drafts: [DraftKey: Draft] = [:]
  private var timeout: Task<Void, Never>?
  private var focusAfterLoad = false
  private var lastRead: Int?
  private var alert: (key: DraftKey, text: String)?
  private let emit: (Action) -> Void
  var onStageChange: ((Stage) -> Void)?
  var onReturnToTray: (() -> Void)?

  init(session: String, bots: [Bot], labels: Labels, emit: @escaping (Action) -> Void) {
    self.session = session
    self.bots = bots
    self.labels = labels
    self.active = bots[0]
    self.emit = emit
  }

  var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
  var motion: Animation? { reduceMotion ? nil : .spring(duration: 0.4, bounce: 0.11) }
  var flight: MenuFlight {
    var pose = swipe.flight ?? MenuFlight(stage: stage)
    pose.availableHeight = availableHeight
    let slot = max(0, min(swipe.position, CGFloat(bots.count - 1)))
    let left = Int(slot)
    let right = min(left + 1, bots.count - 1)
    let a = min(summaryHeights[bots[left].id] ?? Stage.preview.height, pose.previewLimit)
    let b = min(summaryHeights[bots[right].id] ?? Stage.preview.height, pose.previewLimit)
    // Make room for the taller bubble as it enters, and keep that room
    // until most of it has left the page on the reverse swipe.
    let t = slot - CGFloat(left)
    let amount: CGFloat = b > a ? 1 - pow(1 - t, 3) : pow(t, 3)
    pose.extraHeight = max(0, a + (b - a) * amount - Stage.preview.height)
    return pose
  }
  func measureSummary(_ height: CGFloat, for botID: String) {
    guard summaryHeights[botID] != height, bots.contains(where: { $0.id == botID }) else { return }
    withAnimation(reduceMotion ? nil : .smooth(duration: 0.18)) { summaryHeights[botID] = height }
  }
  var index: Int { bots.firstIndex { $0.id == active.id } ?? 0 }
  func previewMessage(for bot: Bot) -> Message? {
    page(for: bot)?.messages.last
  }

  func preview(for bot: Bot) -> String {
    if let message = previewMessage(for: bot) { return message.text }
    if let alert, alert.key == bot.key { return alert.text }
    return page(for: bot) == nil ? (bot.preview ?? "") : ""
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
    guard stage != .hidden, thread?.botId != update.botId,
      let slot = bots.firstIndex(where: { $0.key == update.key })
    else { return }
    if stage == .preview {
      guard slot == index, !update.canSend, update.displayedSeq == 0 else { return }
      let first = imageQueue.first
      imageQueue.removeAll { update.messages.last?.id != $0.messageId || !update.contains($0) }
      remember(update)
      if first != imageQueue.first { loadNextImage() }
      return
    } else {
      guard abs(slot - index) <= 1, !recent.contains(where: { $0.key == update.key }) else {
        return
      }
    }
    remember(update)
  }

  func roster(_ list: [Bot], labels: Labels) {
    self.labels = labels
    let known = Dictionary(uniqueKeysWithValues: list.map { ($0.id, $0) })
    func matches(_ key: DraftKey) -> Bool {
      guard let bot = known[key.bot] else { return false }
      return bot.key == key
    }
    drafts = drafts.filter { matches($0.key) }
    images.removeAll { !matches(DraftKey(bot: $0.key.botId, thread: $0.key.threadId)) }
    recent.removeAll { page in
      guard matches(page.key) else { return true }
      let prior = bots.first { $0.id == page.botId }
      return prior?.preview != known[page.botId]?.preview
        || prior?.updatedAt != known[page.botId]?.updatedAt
    }
    if let current = thread, !matches(current.key) {
      thread = nil
      imageQueue.removeAll()
      lastRead = nil
      loadingOlder = false
    }
    guard !list.isEmpty else {
      dismiss()
      return
    }
    let changed = list.map(\.id) != bots.map(\.id)
    if changed { summaryHeights = summaryHeights.filter { known[$0.key] != nil } }
    bots = list
    guard let selected = list.first(where: { $0.id == active.id }) else {
      dismiss()
      active = list[0]
      thread = nil
      swipe.settle(at: 0)
      return
    }
    if selected.key != active.key {
      dismiss()
      summaryHeights[selected.id] = nil
    }
    active = selected
    if changed { swipe.settle(at: index) }
  }

  func notify(botId: String, threadId: String, text: String) {
    guard stage == .hidden || (stage == .preview && botId == active.id),
      let bot = bots.first(where: { $0.id == botId && $0.threadId == threadId })
    else { return }
    alert = (bot.key, text)
    present(.preview, bot: bot)
  }

  func present(_ next: Stage, bot: Bot? = nil, focus: Bool = false) {
    timeout?.cancel()
    let changed = bot.map { $0.id != active.id } ?? false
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
    let centerFirst = changed && !stage.subscribed
    if centerFirst, let bot {
      var placement = Transaction(animation: nil)
      placement.disablesAnimations = true
      withTransaction(placement) {
        active = bot
        swipe.settle(at: index)
      }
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
      if !centerFirst {
        if let bot { active = bot }
        swipe.settle(at: index)
      }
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
        try? await Task.sleep(for: .seconds(6))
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
    let firstSnapshot = thread == nil
    if thread?.threadId != update.threadId { lastRead = nil }
    thread = update
    if firstSnapshot { recent.removeAll { $0.botId == update.botId } }
    let first = imageQueue.first
    imageQueue.removeAll { !update.contains($0) }
    if first != imageQueue.first { loadNextImage() }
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

  private func allowsImage(_ key: ImageKey) -> Bool {
    guard key.botId == active.id else { return false }
    if stage == .chat { return thread?.contains(key) == true }
    let page = stage == .preview ? page(for: active) : thread
    return stage != .hidden && page?.messages.last?.id == key.messageId
      && page?.contains(key) == true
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

  func draft(_ key: DraftKey) -> Draft { drafts[key] ?? Draft() }

  // A field editor can commit marked text after its owner has switched chats.
  func binding(_ key: DraftKey) -> Binding<String> {
    Binding(
      get: { self.draft(key).text },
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

  func send(_ key: DraftKey) {
    let draft = draft(key)
    guard stage.subscribed, active.id == key.bot, key == thread?.key, thread?.canSend == true,
      error == nil, draft.canSubmit
    else { return }
    let nonce = draft.nonce ?? UUID().uuidString
    drafts[key] = Draft(text: draft.text, nonce: nonce)
    if stage == .reply { present(.chat) }
    emit(
      Action(
        type: .send, session: session, botId: key.bot, threadId: key.thread,
        text: draft.trimmed, nonce: nonce))
  }

  func result(botId: String, nonce: String?, error message: String?, older: Bool = false) {
    if let nonce {
      guard let key = drafts.first(where: { $0.key.bot == botId && $0.value.nonce == nonce })?.key
      else {
        return
      }
      if let message {
        drafts[key]?.error = message
      } else {
        drafts[key] = nil
        if stage == .chat && key == thread?.key { focusRequest += 1 }
      }
    } else if active.id == botId && stage.subscribed {
      loadingOlder = false
      if older { olderError = message } else { error = message }
    }
  }
}
