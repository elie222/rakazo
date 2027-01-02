import SwiftUI

// Interaction determines what the panel may do, independently of its size.
enum Stage {
  case hidden, pending, preview, reply, chat

  var isNotification: Bool { self == .pending || self == .preview }
  var visible: Bool { self != .hidden && self != .pending }
  var subscribed: Bool { self == .reply || self == .chat }
}

@MainActor @Observable
final class Conversation {
  let session: String
  let swipe = PanelSwipe()
  private(set) var bots: [Bot]
  private(set) var labels: Labels
  private(set) var rules: AttachmentRules
  private(set) var index = 0
  var active: Bot { bots[index] }
  private(set) var stage = Stage.hidden
  private(set) var thread: Transcript?
  // Only the live thread can own the composer, pagination or a read receipt.
  private var recent: [Transcript] = []
  private var images: [(key: ImageKey, source: String)] = []
  // Pictures sent from here, so their rows never wait for a download.
  private var previews: [String: CGImage] = [:]
  @ObservationIgnored private var imageQueue: [ImageKey] = []
  private var summaryHeights: [ConversationKey: CGFloat] = [:]
  private var editorHeights: [ConversationKey: CGFloat] = [:]
  private var composerGrowth: [ConversationKey: CGFloat] = [:]
  var availableHeight = MenuFlight.maxHeight
  var panelHeight: CGFloat { min(availableHeight, MenuFlight.maxHeight) }
  private var previewLimit: CGFloat { MenuFlight.previewLimit(in: panelHeight) }

  // A standalone completion notice belongs only to the preview. Don't hide
  // it because an unrelated message underneath happens to be tall.
  var fitsPreview: Bool {
    (summaryHeights[active.key] ?? 0) <= previewLimit
      || separateNotice(on: page(for: active)) != nil
  }
  var showsTranscript: Bool { stage == .chat || (stage.visible && !fitsPreview) }

  // The last page stays mounted after the panel closes, and its neighbors stay
  // mounted beside it. Only the page on screen may run a repeating animation.
  func isReading(_ key: ConversationKey) -> Bool { showsTranscript && active.key == key }

  private(set) var error: String?
  private(set) var loadingOlder = false
  private(set) var olderError: String?
  private(set) var focusRequest = 0
  private var composers: [ConversationKey: Composer] = [:]
  var departure: Departure? { composers[active.key]?.departure }
  private var timeout: Task<Void, Never>?
  private var lastRead: Int?
  private var alert: (key: ConversationKey, text: String)?
  private let emit: (Action) -> Void
  var onStageChange: ((Stage) -> Void)?
  var onReturnToTray: (() -> Void)?
  var onPickFiles: (() -> Void)?
  var onFocus: (() -> Void)?

  init(
    session: String, bots: [Bot], labels: Labels, rules: AttachmentRules,
    emit: @escaping (Action) -> Void
  ) {
    self.session = session
    self.bots = bots
    self.labels = labels
    self.rules = rules
    self.emit = emit
  }

  var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
  var motion: Animation? { reduceMotion ? nil : .spring(duration: 0.4, bounce: 0.11) }
  private var restingFlight: MenuFlight {
    if !stage.visible { return MenuFlight() }
    if showsTranscript { return .chat }
    return stage == .reply ? .reply : .preview
  }

  var flight: MenuFlight {
    var pose = swipe.flight ?? restingFlight
    pose.chatHeight = panelHeight
    pose.position = swipe.position
    let slot = max(0, min(pose.position, CGFloat(bots.count - 1)))
    let left = Int(slot)
    let right = min(left + 1, bots.count - 1)
    func measured(_ index: Int) -> CGFloat {
      min(summaryHeights[bots[index].key] ?? MenuFlight.minPreviewHeight, previewLimit)
    }
    let a = measured(left)
    let b = measured(right)
    // Reserve room early for a taller incoming bubble and release it late.
    let t = slot - CGFloat(left)
    let amount: CGFloat = b > a ? 1 - pow(1 - t, 3) : pow(t, 3)
    pose.extraHeight = max(0, a + (b - a) * amount - MenuFlight.minPreviewHeight)
    let grown = growth(for: bots[left].key)
    pose.composerGrowth = grown + (growth(for: bots[right].key) - grown) * t
    return pose
  }

  var acceptsReply: Bool { thread?.canSend != false && error == nil }

  func growth(for key: ConversationKey) -> CGFloat {
    key == active.key && !acceptsReply ? 0 : composerGrowth[key] ?? 0
  }

  private func contentGrowth(_ key: ConversationKey) -> CGFloat {
    guard let composer = composers[key] else { return 0 }
    var height: CGFloat = 0
    if !composer.draft.attachments.isEmpty { height += MenuFlight.attachmentRow }
    if composer.notice != nil { height += MenuFlight.noticeRow }
    if !composer.draft.input.isEmpty {
      height += max(0, (editorHeights[key] ?? 0) - MenuFlight.editorLine)
    }
    return height
  }

  // Only the composer's height moves with this animation. A departing message
  // and the transcript below it keep their own timing.
  private func resizeComposer(_ key: ConversationKey) {
    let height = contentGrowth(key)
    guard height != composerGrowth[key] ?? 0 else { return }
    withAnimation(reduceMotion ? nil : .smooth(duration: 0.2)) {
      composerGrowth[key] = height
    }
  }

  func measureEditor(_ height: CGFloat, for key: ConversationKey) {
    guard editorHeights[key] != height else { return }
    editorHeights[key] = height
    resizeComposer(key)
  }

  func measureSummary(_ height: CGFloat, for key: ConversationKey, loaded: Bool) {
    guard let bot = bots.first(where: { $0.key == key }),
      loaded == (page(for: bot) != nil)
    else { return }
    let tall = height > previewLimit
    let reveal = stage == .pending && key == active.key && (loaded || tall)
    guard summaryHeights[key] != height || reveal else { return }
    let wasExpanded = showsTranscript
    let opening = reveal || (key == active.key && tall && !wasExpanded)
    let animation = opening ? MenuFlight.openMotion : Animation.smooth(duration: 0.18)
    withAnimation(reduceMotion ? nil : animation) { summaryHeights[key] = height }
    if reveal {
      revealPreview()
    } else if wasExpanded != showsTranscript {
      onStageChange?(stage)
    }
  }

  struct Preview {
    let message: Message?
    let text: String
    let notice: String?
    let loaded: Bool
  }

  func preview(for bot: Bot) -> Preview {
    let page = page(for: bot)
    let message: Message?
    if bot.key == active.key, let departure {
      message = departure.preview
    } else {
      message = page.flatMap { rows(for: $0).messages.last }
    }
    let fallback = alert?.key == bot.key ? alert?.text : nil
    return Preview(
      message: message,
      text: message?.text ?? fallback ?? (page == nil ? bot.preview ?? "" : ""),
      notice: separateNotice(on: page), loaded: page != nil)
  }

  private func separateNotice(on page: Transcript?) -> String? {
    guard let page, page.separateNotice == true, !page.messages.isEmpty, alert?.key == page.key
    else { return nil }
    return alert?.text
  }

  // Keep original indices for hit targets and stable identities as the
  // window moves. Construct only the visible slots and their neighbors.
  func botWindow(around position: CGFloat, radius: CGFloat) -> Slice<EnumeratedSequence<[Bot]>> {
    let first = max(0, Int(ceil(position - radius)))
    let last = min(bots.count - 1, Int(floor(position + radius)))
    return bots.enumerated().dropFirst(first).prefix(max(0, last - first + 1))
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
    guard stage != .hidden, !update.canSend, update.displayedSeq == nil, update.retained == nil,
      thread?.botId != update.botId,
      let slot = bots.firstIndex(where: { $0.key == update.key })
    else { return }
    if stage.isNotification {
      guard slot == index else { return }
    } else {
      guard abs(slot - index) <= 1, !recent.contains(where: { $0.key == update.key }) else {
        return
      }
    }
    remember(update)
    if stage.isNotification { pruneImageQueue() }
  }

  func roster(_ list: [Bot], labels: Labels, rules: AttachmentRules) {
    self.labels = labels
    self.rules = rules
    let selected = active.key
    let known = Dictionary(uniqueKeysWithValues: list.map { ($0.id, $0) })
    func matches(_ key: ConversationKey) -> Bool { known[key.bot]?.key == key }
    if !matches(selected) { dismiss() }
    composers = composers.filter { matches($0.key) }
    summaryHeights = summaryHeights.filter { matches($0.key) }
    editorHeights = editorHeights.filter { matches($0.key) }
    composerGrowth = composerGrowth.filter { matches($0.key) }
    images.removeAll { !matches($0.key.conversation) }
    recent.removeAll { page in
      guard matches(page.key) else { return true }
      let prior = bots.first { $0.id == page.botId }
      return prior?.preview != known[page.botId]?.preview
        || prior?.updatedAt != known[page.botId]?.updatedAt
    }
    guard !list.isEmpty else { return }
    let previous = bots
    let changed = list.map(\.id) != previous.map(\.id)
    bots = list.enumerated().map { index, bot in
      guard bot.reuseIcon == true, previous.indices.contains(index), previous[index].key == bot.key
      else { return bot }
      var restored = bot
      restored.reuseIcon = nil
      restored.icon = previous[index].icon
      restored.photo = previous[index].photo
      restored.logo = previous[index].logo
      return restored
    }
    if changed {
      index = list.firstIndex { $0.id == selected.bot } ?? 0
      swipe.settle(at: index)
    }
  }

  func notify(botId: String, threadId: String, text: String) {
    let key = ConversationKey(bot: botId, thread: threadId)
    guard stage == .hidden || (stage.isNotification && key == active.key),
      let slot = bots.firstIndex(where: { $0.key == key })
    else { return }
    // A notification can precede the roster change that invalidates an old page.
    recent.removeAll()
    imageQueue.removeAll()
    alert = (key, text)
    transition(to: stage == .preview ? .preview : .pending, slot: slot)

    // Prefer a measured snapshot over an excerpt, but still show the alert
    // if the read stalls. Hovering or opening the chat cancels both waits.
    timeout?.cancel()
    timeout = Task { [weak self] in
      let fallback = Duration.milliseconds(420)
      try? await Task.sleep(for: fallback)
      guard !Task.isCancelled else { return }
      self?.revealPreview()
      try? await Task.sleep(for: .seconds(6) - fallback)
      if !Task.isCancelled { self?.dismiss() }
    }
  }

  private func revealPreview() {
    guard stage == .pending else { return }
    transition(to: .preview, slot: index)
  }

  func hoverPreview() {
    if stage == .preview { present(.reply) }
  }

  // Only a click or scroll promotes a full-height notification to a chat.
  func engageTranscript(focus: Bool = false) {
    if showsTranscript && stage != .chat { present(.chat, focus: focus) }
  }

  func present(_ next: Stage, bot: Bot? = nil, focus: Bool = false) {
    let key = bot?.key ?? active.key
    guard next.subscribed, let slot = bots.firstIndex(where: { $0.key == key }) else { return }
    timeout?.cancel()
    let changed = slot != index
    let select = !stage.subscribed || changed
    if changed || next != .chat { finishSend() }
    if changed {
      if let thread { remember(thread) }
      alert = nil
    }
    if select { resetThread() }
    transition(to: next, slot: slot)
    if focus { focusRequest += 1 }
    if select { requestThread() }
  }

  private func resetThread() {
    resetSubscription()
    lastRead = nil
  }

  private func resetSubscription() {
    thread = nil
    error = nil
    loadingOlder = false
    olderError = nil
    imageQueue.removeAll()
  }

  private func transition(to next: Stage, slot: Int) {
    func center() {
      index = slot
      swipe.settle(at: slot)
    }
    // Select the notification's portrait before it leaves the menu item.
    let centerFirst = slot != index && !stage.subscribed
    if centerFirst {
      var placement = Transaction(animation: nil)
      placement.disablesAnimations = true
      withTransaction(placement, center)
    }
    let animation: Animation
    switch next {
    case .hidden: animation = .smooth(duration: flight.remainingCloseTime)
    case .reply where stage == .chat: animation = .smooth(duration: MenuFlight.closeTime)
    case .preview where stage == .pending, .chat where stage != .chat:
      animation = MenuFlight.openMotion
    default: animation = .spring(duration: 0.32, bounce: 0.06)
    }
    withAnimation(reduceMotion ? nil : animation) {
      // Install the destination and release any drag in one transaction.
      stage = next
      if !centerFirst { center() }
    }
    onStageChange?(next)
  }

  func toggle() {
    if stage == .chat { dismiss() } else { present(.chat, focus: true) }
  }

  func dismiss() {
    guard stage != .hidden else { return }
    timeout?.cancel()
    finishSend()
    // Preserve only the visible page while reopening waits for a fresh read.
    recent = error == nil ? page(for: active).map { [$0] } ?? [] : []
    transition(to: .hidden, slot: index)
    resetThread()
    alert = nil
    images.removeAll()
    if !composers.values.contains(where: \.draft.pending) { previews.removeAll() }
    emit(Action(type: .close, session: session))
  }

  func open() {
    emit(Action(type: .open, session: session, botId: active.id, threadId: active.threadId))
    dismiss()
  }

  func requestThread() {
    guard stage.subscribed else { return }
    // Retry cancels outstanding images. Wait for a fresh snapshot before
    // visible rows can request them again, even if the messages are identical.
    if error != nil { resetSubscription() }
    emit(Action(type: .select, session: session, botId: active.id, threadId: active.threadId))
  }

  func receive(_ packet: Transcript) {
    guard stage.subscribed, active.key == packet.key else { return }
    var update = packet
    // The pipe is ordered. A new subscription always starts with a full page.
    // Only the live page may supply the prefix, never a preview or local draft.
    if let count = packet.retained {
      guard let thread, thread.key == packet.key, count > 0, count <= thread.messages.count,
        count + packet.messages.count <= 200
      else { return }
      var messages = thread.messages
      messages.replaceSubrange(count..., with: packet.messages)
      update.messages = messages
      update.retained = nil
    }
    if !loadingOlder, error == nil, thread == update { return }
    if thread == nil { recent.removeAll { $0.key == update.key } }
    thread = update
    composers[update.key]?.reconcile(through: update.displayedSeq)
    pruneImageQueue()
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

  func preview(_ artifactId: String) -> CGImage? { previews[artifactId] }

  func uploaded(nonce: String, artifactId: String) {
    if let picture = previews[nonce] { previews[artifactId] = picture }
  }

  var imagePage: Transcript? {
    stage.isNotification ? page(for: active) : thread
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
    guard allowsImage(key), source(for: key) == nil, previews[key.artifactId] == nil,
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

  func draft(_ key: ConversationKey) -> Draft {
    // Keep the draft in place while the panel closes. A preview never shows one.
    guard !stage.isNotification else { return Draft() }
    return composers[key]?.draft ?? Draft()
  }

  // A field editor can commit marked text after its owner has switched chats.
  func binding(_ key: ConversationKey) -> Binding<String> {
    Binding(
      get: { self.draft(key).input },
      set: { text in
        guard self.stage.subscribed, self.bots.contains(where: { $0.key == key }) else { return }
        self.composers[key, default: Composer()].edit(text)
        self.resizeComposer(key)
      })
  }

  func notice(_ key: ConversationKey) -> String? { composers[key]?.notice }

  func canAttach(_ key: ConversationKey) -> Bool {
    stage.subscribed && key == active.key && acceptsReply && !draft(key).pending
  }

  func beginReading(_ key: ConversationKey) { composers[key, default: Composer()].beginReading() }

  func finishReading(_ key: ConversationKey, files: [Attachment], skipped: [String]) {
    // The conversation can disappear from the roster while its files load.
    guard bots.contains(where: { $0.key == key }), composers[key] != nil else { return }
    let extra = composers[key]!.finishReading(files, limit: rules.maxCount)
    let names = skipped + extra.map { labels.tooMany.replacing("{name}", with: $0.name) }
    if !names.isEmpty {
      composers[key]!.warn(
        labels.skipped.replacing("{items}", with: names.joined(separator: ", ")))
    }
    resizeComposer(key)
    if key == active.key && stage.subscribed { focusRequest += 1 }
    if names.isEmpty && composers[key]!.sendsWhenRead { send(key) }
  }

  func detach(_ id: String, from key: ConversationKey) {
    composers[key]?.remove(id)
    resizeComposer(key)
  }

  // Local rows affect presentation only. Pagination, reads and permissions
  // always use the unmodified subscription snapshot.
  func rows(for page: Transcript) -> TranscriptRows {
    guard stage.subscribed, let composer = composers[page.key] else {
      return TranscriptRows(messages: page.messages)
    }
    return composer.rows(for: page)
  }

  func finishSend() {
    guard departure != nil else { return }
    composers[active.key]?.finishSend(through: thread?.displayedSeq)
  }

  func send(_ key: ConversationKey, asFile: Bool = false) {
    guard stage.subscribed, active.key == key, let thread, key == thread.key, thread.canSend,
      error == nil, let files = composers[key]?.draft.files,
      let message = composers[key]?.submit(
        in: thread, animate: !reduceMotion, growth: composerGrowth[key] ?? 0)
    else { return }
    for file in files { previews[file.id] = file.thumbnail }
    // The departure takes over the height it leaves behind.
    composerGrowth[key] = 0
    if stage == .reply { present(.chat) }
    for file in files {
      emit(
        Action(
          type: .attach, session: session, botId: key.bot, threadId: key.thread,
          name: file.name, data: file.data, nonce: file.id))
    }
    emit(
      Action(
        type: .send, session: session, botId: key.bot, threadId: key.thread,
        text: message.text, files: files.isEmpty ? nil : files.map(\.id),
        asFile: asFile ? true : nil, nonce: message.id))
  }

  func sent(botId: String, nonce: String, seq: Int) {
    guard let bot = bots.first(where: { $0.id == botId }) else { return }
    let displayed = page(for: bot)?.displayedSeq
    guard composers[bot.key]?.sent(nonce: nonce, seq: seq, displayedSeq: displayed) == true
    else { return }
    if stage == .chat && bot.key == thread?.key { focusRequest += 1 }
  }

  func failed(
    botId: String, nonce: String? = nil, message: String, older: Bool = false,
    imageRefused: Bool = false
  ) {
    if let nonce {
      guard let bot = bots.first(where: { $0.id == botId }) else { return }
      composers[bot.key]?.failed(nonce: nonce, message: message, imageRefused: imageRefused)
      resizeComposer(bot.key)
    } else if active.id == botId && stage.subscribed {
      loadingOlder = false
      if older { olderError = message } else { error = message }
    }
  }
}
