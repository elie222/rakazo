import SwiftUI
import WatchKit
import WidgetKit

@main
struct RakazoWatch: App {
  @State private var connection = WatchConnection()

  var body: some Scene {
    WindowGroup { WatchChats(connection: connection) }
  }
}

private struct WatchChats: View {
  let connection: WatchConnection
  @Environment(\.scenePhase) private var phase
  @State private var scope: UUID?
  @State private var rosterVersion = 0
  @State private var chats: [WatchChatRow] = []
  @State private var path: [WatchChatRow.ID] = []
  @State private var failure: WatchFailure?
  @State private var loading = false
  @State private var needsReload = false
  @State private var canTranscribe: Bool?
  @State private var pictureBatch = UUID()
  /// The chat a complication opened, waiting for the list that has it.
  @State private var voiceTarget: WatchChat?
  @State private var listenFor: String?
  /// The Space whose bots take live calls: as the iPhone said last, or as the saved access lets them.
  @State private var liveSpace: String?
  @State private var call: WatchCall?
  @State private var callRequest: WatchMessage?
  @State private var reviewing: WatchMessage?
  @State private var answering = false

  var body: some View {
    NavigationStack(path: $path) {
      List {
        if let failure {
          Text(failure.label)
          let callable = failure == .unavailable ? WatchShelf.load().filter(takesCalls) : []
          if !callable.isEmpty {
            Section("Call") {
              ForEach(callable) { bot in
                Button { startCall(bot) } label: {
                  HStack(spacing: 8) {
                    WatchAvatar(bot: bot)
                    Text(bot.name).lineLimit(1)
                  }
                }
              }
            }
          }
        } else if scope == nil {
          ProgressView()
        } else if chats.isEmpty {
          Text("No chats")
        }
        // The relay names Spaces only when there are several, and sends each Space's chats together.
        ForEach(sections, id: \.first?.id) { rows in
          Section {
            ForEach(rows) { row in
              NavigationLink(value: row.id) { WatchChatSummary(row: row) }
            }
          } header: {
            if let space = rows.first?.space { Text(space) }
          }
        }
      }
      .navigationTitle("Chats")
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button("Refresh", systemImage: "arrow.clockwise") { Task { await load() } }
            .labelStyle(.iconOnly)
            .disabled(loading)
        }
      }
      .navigationDestination(for: WatchChatRow.ID.self) { id in
        if let scope, let row = chats.first(where: { $0.id == id }) {
          WatchConversation(
            connection: connection, row: row, scope: scope, rosterVersion: rosterVersion, fallbackVoice: canTranscribe,
            listenFor: $listenFor,
            call: takesCalls(WatchShelfChat(row)) ? { startCall(WatchShelfChat(row)) } : nil
          ) {
            // Only a refreshed roster can establish that the open chat is gone.
            needsReload = true
          }
        }
      }
    }
    .task(id: [connection.reachable, phase == .active]) {
      guard phase == .active else { return }
      if connection.reachable {
        if loading { needsReload = true } else { await load() }
        return
      }
      // The iPhone is found a moment after the start.
      try? await Task.sleep(for: .seconds(1))
      if !Task.isCancelled && chats.isEmpty { failure = .unavailable }
    }
    .onChange(of: path) { if path.isEmpty { listenFor = nil } }
    .onChange(of: connection.rosterRevision) {
      needsReload = true
    }
    .onChange(of: connection.identityRevision) {
      clearChats()
      needsReload = true
    }
    .onOpenURL(perform: openVoiceURL)
    .onChange(of: WatchLaunch.shared.url, initial: true) {
      guard let url = WatchLaunch.shared.url else { return }
      WatchLaunch.shared.url = nil
      openVoiceURL(url)
    }
    .onChange(of: needsReload && !loading && phase == .active) { _, ready in
      guard ready else { return }
      needsReload = false
      Task { await load() }
    }
    .onChange(of: phase) {
      if phase == .background { clearChats() }
      if phase == .active { call?.appBecameActive() }
    }
    // Read when someone looks: the app can start in the background, with the watch locked.
    .onChange(of: phase, initial: true) {
      if phase == .active && liveSpace == nil { liveSpace = connection.callSpace }
    }
    .onChange(of: connection.callIdentity) {
      liveSpace = connection.callSpace
      if let identity = connection.callIdentity { call?.identityChanged(to: identity) }
    }
    .fullScreenCover(isPresented: .init(get: { call != nil }, set: { if !$0 { closeCall() } })) {
      if let call {
        WatchCallScreen(
          call: call, request: callRequest, review: { reviewing = $0 },
          retry: { startCall(call.bot) }, close: closeCall
        )
        .presentationBackground(.black)
        .toolbar(.hidden, for: .navigationBar)
        .interactiveDismissDisabled()
        .onChange(of: call.ending) { if call.ending == .done { closeCall() } }
        .task(id: FollowedCall(call: call, scope: scope, near: connection.reachable)) {
          await followWork(of: call)
        }
        .sheet(item: $reviewing) { message in
          if let prompt = message.prompt {
            WatchReview(prompt: prompt, busy: $answering) { answer(message, $0, in: call) }
          }
        }
      }
    }
  }

  private func takesCalls(_ bot: WatchShelfChat) -> Bool {
    bot.kind == WatchChat.Kind.bot.rawValue && liveSpace != nil && bot.spaceId == liveSpace
  }

  private func startCall(_ bot: WatchShelfChat) {
    call?.hangUp()
    closeCall()
    let call = WatchCall(
      bot: bot, identity: connection.callIdentity, access: connection.callAccess,
      file: connection.file)
    self.call = call
    Task { await call.start() }
  }

  private func closeCall() {
    call?.hangUp()
    call = nil
    callRequest = nil
    reviewing = nil
  }

  /// Restarts when the bot is handed more work, or the iPhone can tell about it again.
  private struct FollowedCall: Equatable {
    let handedOver: Int
    let scope: UUID?
    let near: Bool

    @MainActor init(call: WatchCall, scope: UUID?, near: Bool) {
      handedOver = call.handedOver
      self.scope = scope
      self.near = near
    }
  }

  /// Shows what the bot asks for while it works on something from the call. The server says by
  /// voice that it waits; answering needs the chat, which the iPhone reads.
  private func followWork(of call: WatchCall) async {
    guard call.handedOver > 0, connection.reachable, let scope else { return }
    let chat = WatchChat(kind: .bot, id: call.bot.id, name: call.bot.name)
    while !Task.isCancelled, call.ending == nil {
      guard
        let thread = try? await connection.request(
          WatchRequest(action: .thread, scope: scope, chat: chat)), !Task.isCancelled
      else { return }
      let asked = thread.messages?.last { $0.prompt != nil }
      if let asked, asked.id != callRequest?.id { WKInterfaceDevice.current().play(.notification) }
      callRequest = asked
      guard thread.botWorking == true || asked != nil else { return }
      guard
        (try? await connection.request(WatchRequest(action: .wait, scope: scope, chat: chat))) != nil
      else { return }
    }
  }

  private func answer(_ message: WatchMessage, _ answer: String, in call: WatchCall) -> Task<Void, Error>? {
    guard let scope, let prompt = message.prompt else { return nil }
    let chat = WatchChat(kind: .bot, id: call.bot.id, name: call.bot.name)
    return Task {
      _ = try await connection.request(
        WatchRequest(action: .answer, scope: scope, chat: chat, text: answer, nonce: UUID(),
          messageId: message.id, prompt: prompt))
      if callRequest?.id == message.id { callRequest = nil }
    }
  }

  private var sections: [[WatchChatRow]] {
    chats.reduce(into: []) { sections, row in
      if let last = sections.last?.last, last.chat.spaceId == row.chat.spaceId { sections[sections.count - 1].append(row) }
      else { sections.append([row]) }
    }
  }

  private func openVoiceURL(_ url: URL) {
    guard let target = WatchShelf.voiceTarget(url), let kind = WatchChat.Kind(rawValue: target.kind)
    else { return }
    let shelved = WatchShelf.load().first { $0.id == target.id }
    if kind == .bot, let shelved, let space = connection.callSpace, shelved.spaceId == space {
      if call?.bot.id != shelved.id || call?.ending != nil { startCall(shelved) }
      return
    }
    let name = shelved?.name ?? ""
    voiceTarget = WatchChat(kind: kind, id: target.id, name: name)
    openVoiceTarget()
    if voiceTarget != nil { Task { await load() } }
  }

  private func openVoiceTarget() {
    guard scope != nil, let target = voiceTarget,
      let row = chats.first(where: { $0.chat.kind == target.kind && $0.id == target.id })
    else { return }
    voiceTarget = nil
    path = [row.id]
    listenFor = row.id
  }

  private func saveShelf(_ bots: [WatchBot], rows: [WatchChatRow]) -> Bool {
    let before = WatchShelf.load()
    let saved = bots.map { bot in
      WatchShelfChat(
        kind: WatchChat.Kind.bot.rawValue, id: bot.id, name: bot.name, color: bot.color,
        // A list that did not wait for a picture must not take it off the watch face.
        avatar: rows.first { $0.chat.kind == .bot && $0.id == bot.id }?.avatar
          ?? before.first { $0.id == bot.id && $0.color == bot.color }?.avatar,
        space: bot.space, spaceId: bot.spaceId, picture: bot.picture)
    }
    if before == saved { return true }
    guard WatchShelf.save(saved) else { return false }
    WidgetCenter.shared.invalidateConfigurationRecommendations()
    WidgetCenter.shared.reloadTimelines(ofKind: WatchShelf.complicationKind)
    if #available(watchOS 26.0, *) {
      ControlCenter.shared.reloadControls(ofKind: WatchShelf.talkControlKind)
    }
    RakazoShortcuts.updateAppShortcutParameters()
    return true
  }

  /// Any bot on the bounded shelf can have a complication. Fetch only missing pictures, newest first.
  private func loadFacePictures(
    _ bots: [WatchBot], scope: UUID, batch: UUID, refreshAccess: Bool
  ) async {
    guard batch == pictureBatch, self.scope == scope else { return }
    let pictured = bots.filter { $0.picture != nil }
    var changed = false
    defer {
      if changed { WidgetCenter.shared.reloadTimelines(ofKind: WatchShelf.complicationKind) }
    }
    for bot in pictured {
      guard batch == pictureBatch, self.scope == scope else { return }
      let id = bot.id
      guard let key = bot.picture, WatchShelf.facePicture(id, key: key) == nil else { continue }
      let picture: Data
      do {
        let reply = try await connection.request(
          WatchRequest(action: .picture, scope: scope, bot: id, pictureKey: key))
        guard let data = reply.picture else { continue }
        picture = data
      } catch WatchFailure.reload where !refreshAccess {
        // The refreshed roster can still include a bot whose picture is unavailable.
        continue
      } catch WatchFailure.reload, WatchFailure.signIn {
        // A picture check can be the first sign that a saved bot is no longer accessible.
        guard batch == pictureBatch, self.scope == scope, phase == .active else { return }
        if refreshAccess { await load(refreshPictureAccess: false) }
        return
      } catch {
        continue
      }
      guard batch == pictureBatch, self.scope == scope else { return }
      changed = WatchShelf.saveFacePicture(picture, id: id, key: key) || changed
    }
  }

  private func clearChats() {
    voiceTarget = nil
    listenFor = nil
    path = []
    chats = []
    scope = nil
    failure = nil
  }

  private func load(refreshPictureAccess: Bool = true) async {
    guard !loading else { return }
    let identity = connection.identityRevision
    let requested = voiceTarget
    let visible = chats.first { $0.id == path.last }?.chat
    loading = true
    defer { loading = false }
    do {
      // The relay keeps the chat a complication opened in the list, however old it is.
      let reply = try await connection.request(WatchRequest(action: .chats, chat: requested ?? visible))
      guard phase == .active, !Task.isCancelled, identity == connection.identityRevision
      else { return }
      // A newly opened chat may be outside the bounded roster this request pinned.
      // Keep its view alive and ask again with the new selection.
      if let id = path.last, id != visible?.id, id != requested?.id,
        reply.chats?.contains(where: { $0.id == id }) != true {
        needsReload = true
        return
      }
      scope = reply.scope
      rosterVersion += 1
      chats = reply.chats ?? []
      if let id = path.last, !chats.contains(where: { $0.id == id }) {
        path = []
        listenFor = nil
      }
      canTranscribe = reply.transcribe
      failure = nil
      if let space = reply.liveSpace { liveSpace = space }
      let saved = saveShelf(reply.bots ?? [], rows: chats)
      openVoiceTarget()
      let batch = UUID()
      pictureBatch = batch
      if saved, let scope {
        Task {
          await loadFacePictures(reply.bots ?? [], scope: scope, batch: batch, refreshAccess: refreshPictureAccess)
        }
      }
      // A tap during a load that asked for another bot or none asks again. A bot that is gone
      // opens nothing, and a later load must not start listening by itself.
      if voiceTarget != nil && voiceTarget != requested { Task { await load() } }
      else { voiceTarget = nil }
      await connection.refreshCallAccess(liveSpace: reply.liveSpace)
    } catch {
      guard !Task.isCancelled, identity == connection.identityRevision else { return }
      failure = error as? WatchFailure ?? .unavailable
      listenFor = nil
      if !path.isEmpty && (failure == .unavailable || failure == .reload) { return }
      path = []
      chats = []
      scope = nil
      // Signed out: the face stops offering the account's bots. Each load replaces them otherwise.
      if failure == .signIn {
        _ = saveShelf([], rows: [])
        WatchShelf.keepFacePictures(of: [])
      }
    }
  }
}

private struct WatchChatSummary: View {
  let row: WatchChatRow

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 8) {
        WatchAvatar(bot: WatchShelfChat(row))
        VStack(alignment: .leading, spacing: 0) {
          Text(row.chat.name).font(.headline).lineLimit(1)
          if let date = WatchDate.parse(row.updatedAt) {
            Text(WatchDate.label(date)).font(.footnote).foregroundStyle(.secondary)
          }
        }
      }
      let preview = row.preview.split(whereSeparator: \.isNewline).joined(separator: " ")
      if !preview.isEmpty {
        Text(preview).font(.footnote).foregroundStyle(.secondary).lineLimit(2)
      }
    }
    .padding(.vertical, 4)
  }
}

struct WatchAvatar: View {
  let bot: WatchShelfChat
  var size: CGFloat = 32

  var body: some View {
    let color = bot.color.flatMap(Color.init(hex:)) ?? Color.gray
    Group {
      if let data = bot.avatar, let image = UIImage(data: data) {
        Image(uiImage: image).resizable().scaledToFill()
      } else {
        ZStack {
          color
          if bot.kind == WatchChat.Kind.group.rawValue {
            Image(systemName: "person.2.fill").font(.system(size: size * 0.4))
          } else {
            Text(bot.name.prefix(1).uppercased()).font(.system(size: size * 0.5, weight: .semibold))
          }
        }
        .foregroundStyle(bot.color.map(Color.isLight(hex:)) == true ? .black : .white)
      }
    }
    .frame(width: size, height: size)
    .clipShape(Circle())
    .accessibilityHidden(true)
  }
}

private extension WatchShelfChat {
  init(_ row: WatchChatRow) {
    self.init(
      kind: row.chat.kind.rawValue, id: row.id, name: row.chat.name, color: row.color,
      avatar: row.avatar, spaceId: row.chat.spaceId)
  }
}

private struct WatchConversation: View {
  let connection: WatchConnection
  let row: WatchChatRow
  let scope: UUID
  let rosterVersion: Int
  @State private var retriedAccess = false
  @State private var recoveringWait = false
  let fallbackVoice: Bool?
  @State private var canTranscribe: Bool?
  /// Set when a complication or shortcut opened the chat to speak a message.
  @Binding var listenFor: String?
  /// Starts a live call with the bot; nil when it takes none.
  let call: (() -> Void)?
  let reloadChats: () -> Void

  @Environment(\.scenePhase) private var phase
  @State private var messages: [WatchMessage] = []
  @State private var botWorking = false
  @State private var working = false
  @State private var failure: WatchFailure?
  @State private var sendFailure: WatchFailure?
  @State private var draft = ""
  @State private var sendNonce = UUID()
  @State private var sendingText: String?
  @State private var needsRefresh = false
  @State private var needsFullRefresh = false
  @State private var recording = false
  @State private var sendAfterWork = false
  @FocusState private var typing: Bool
  @State private var waits = 0

  private var followCursor: Int? {
    guard waits > 0, failure == nil,
      connection.reachable, phase == .active else { return nil }
    return waits
  }

  private var chat: WatchChat { row.chat }
  private var tint: Color { row.color.flatMap(Color.init(hex:)) ?? Color.gray }

  var body: some View {
    ScrollViewReader { proxy in
      ScrollView {
        VStack(spacing: 6) {
          if working && messages.isEmpty { ProgressView() }
          ForEach(messages) { message in
            if !message.text.isEmpty { WatchBubble(message: message, tint: tint) }
            if let prompt = message.prompt {
              NavigationLink {
                WatchReview(prompt: prompt, busy: $working) { answer in
                  startAnswer(message.id, prompt: prompt, answer: answer)
                }
              } label: {
                Label {
                  Text(prompt.kind == .phone ? "Continue on iPhone" : prompt.title).lineLimit(3)
                } icon: {
                  Image(systemName: prompt.kind == .approval ? "hand.raised" : "questionmark.bubble")
                }
              }
            }
          }
          if botWorking { WatchTypingBubble(tint: tint) }
          if let failure = failure ?? sendFailure {
            Text(failure.label).font(.footnote).foregroundStyle(.secondary)
          }
          HStack(spacing: 4) {
            TextField("Message", text: $draft)
              .onSubmit { startSend() }
              .focused($typing)
            if canTranscribe == true {
              Button("Speak", systemImage: "mic.fill") { recording = true }
                .labelStyle(.iconOnly)
                .buttonStyle(.bordered)
                .buttonBorderShape(.circle)
                .fixedSize()
            }
            if let call {
              Button("Call", systemImage: "waveform", action: call)
                .labelStyle(.iconOnly)
                .buttonStyle(.bordered)
                .buttonBorderShape(.circle)
                .fixedSize()
            }
          }
          .disabled(working || failure == .signIn || failure == .unlockPhone)
          .id(Self.composer)
        }
        .padding(.horizontal, 4)
      }
      .defaultScrollAnchor(.bottom)
      .onChange(of: messages.last?.id) { proxy.scrollTo(Self.composer, anchor: .bottom) }
      .onChange(of: botWorking) { proxy.scrollTo(Self.composer, anchor: .bottom) }
    }
    .onChange(of: rosterVersion) {
      guard failure == .reload, !retriedAccess else { return }
      retriedAccess = true
      needsRefresh = true
    }
    .onChange(of: connection.chatRevision) {
      guard phase == .active else { return }
      needsRefresh = true
    }
    .onChange(of: needsRefresh && !working) { _, ready in
      guard ready, phase == .active else { return }
      needsRefresh = false
      let fullRefresh = needsFullRefresh
      needsFullRefresh = false
      Task { await refresh(fullRefresh: fullRefresh) }
    }
    .onChange(of: working) {
      guard !working, sendAfterWork else { return }
      sendAfterWork = false
      startSend()
    }
    .onChange(of: listenFor == chat.id && (call != nil || canTranscribe != nil), initial: true) {
      guard listenFor == chat.id, call != nil || canTranscribe != nil else { return }
      listenFor = nil
      if let call { call() }
      else if canTranscribe == true { recording = true } else { typing = true }
    }
    .sheet(isPresented: $recording) {
      WatchVoiceSheet { audio in
        try await connection.transcribe(audio, scope: scope, chat: chat)
      } finish: { result in
        recording = false
        switch result {
        case .text(let text):
          // The words wait in the composer while they send, so the wrist shows what went out.
          draft = text
          if working { sendAfterWork = true } else { startSend() }
        case .typeInstead:
          typing = true
        }
      }
    }
    .navigationTitle(chat.name)
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) {
        Button("Refresh", systemImage: "arrow.clockwise") { Task { await refresh(fullRefresh: true) } }
          .labelStyle(.iconOnly)
          .disabled(working)
      }
    }
    .task(id: connection.reachable && phase == .active) {
      if connection.reachable && phase == .active { await refresh(fullRefresh: true) }
      else if phase == .active {
        if listenFor == chat.id { listenFor = nil }
        failure = .unavailable
      }
    }
    // The phone's active Space may differ, so follow the visible chat even while idle.
    .task(id: followCursor) {
      guard followCursor != nil else { return }
      for delay in [1, 2, 4, 0] {
        do {
          let reply = try await connection.request(WatchRequest(action: .wait, scope: scope, chat: chat))
          guard !Task.isCancelled else { return }
          recoveringWait = false
          retriedAccess = false
          if reply.changed == true { await refresh() } else { waits += 1 }
          return
        } catch {
          guard !Task.isCancelled else { return }
          let reason = error as? WatchFailure ?? .unavailable
          if reason == .reload {
            // Read with the refreshed scope before resuming the live feed.
            recoveringWait = true
            recoverAccess()
            return
          }
          guard reason == .unavailable, delay > 0 else {
            failure = reason
            return
          }
          // The feed replays from the last read after a server restart.
          do { try await Task.sleep(for: .seconds(delay)) } catch { return }
        }
      }
    }
  }

  private static let composer = "composer"

  private func recoverAccess() {
    // A denied read or stream can persist even after discovery. Retry once per recovery.
    failure = .reload
    if !retriedAccess { reloadChats() }
  }

  private func refresh(fullRefresh: Bool = false) async {
    if fullRefresh {
      retriedAccess = false
      recoveringWait = false
    }
    guard !working else {
      needsFullRefresh = needsFullRefresh || fullRefresh
      needsRefresh = true
      return
    }
    working = true
    defer { working = false }
    await read(fullRefresh: fullRefresh)
  }

  private func read(fullRefresh: Bool = false) async {
    let identity = connection.identityRevision
    do {
      let reply = try await connection.request(WatchRequest(
        action: .thread, scope: scope, chat: chat, includeVoiceStatus: fullRefresh || canTranscribe == nil)
      )
      guard !Task.isCancelled, identity == connection.identityRevision else { return }
      canTranscribe = reply.transcribe ?? canTranscribe ?? fallbackVoice ?? true
      messages = reply.messages ?? []
      botWorking = reply.botWorking == true
      // A refresh lets the sender check delivery. Keep the draft and nonce for a safe retry.
      if fullRefresh && sendFailure == .sendUnconfirmed { sendFailure = nil }
      // A successful read recovers a stale read. Only a live reply recovers a denied wait.
      if !recoveringWait { retriedAccess = false }
      failure = nil
      waits += 1
    } catch {
      guard !Task.isCancelled, identity == connection.identityRevision else { return }
      let reason = error as? WatchFailure ?? .unavailable
      if listenFor == chat.id && (reason != .reload || retriedAccess) { listenFor = nil }
      messages = []
      botWorking = false
      if reason == .reload { recoverAccess() }
      else { failure = reason }
    }
  }

  private func startSend() {
    guard !working, !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
    working = true
    Task { await send() }
  }

  private func send() async {
    defer { working = false }
    sendFailure = nil
    let text = draft
    if text != sendingText {
      sendingText = text
      sendNonce = UUID()
    }
    do {
      _ = try await connection.request(
        WatchRequest(action: .send, scope: scope, chat: chat, text: text, nonce: sendNonce))
    } catch {
      let reason = error as? WatchFailure ?? .sendUnconfirmed
      if reason == .reload {
        sendFailure = .sendRejected
        reloadChats()
      }
      else if reason == .signIn || reason == .unlockPhone { failure = reason }
      else { sendFailure = reason }
      return
    }
    // Words spoken while this sent wait to go next.
    if draft == text { draft = "" }
    sendingText = nil
    await read()
  }

  private func startAnswer(
    _ id: String, prompt: WatchPrompt, answer: String
  ) -> Task<Void, Error>? {
    guard !working else { return nil }
    working = true
    return Task {
      defer { working = false }
      _ = try await connection.request(
        WatchRequest(action: .answer, scope: scope, chat: chat, text: answer, nonce: UUID(),
          messageId: id, prompt: prompt))
      messages.removeAll { $0.id == id }
      await read()
    }
  }
}

private struct WatchBubble: View {
  let message: WatchMessage
  let tint: Color

  var body: some View {
    let alignment: HorizontalAlignment = message.fromUser ? .trailing : .leading
    VStack(alignment: alignment, spacing: 2) {
      if let author = message.author {
        Text(author).font(.caption2).foregroundStyle(.secondary)
      }
      // People's messages show as typed, the way the phone shows them.
      Text(message.fromUser || message.author != nil
        ? AttributedString(message.text) : WatchMarkdown.render(message.text))
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
          message.fromUser ? Color.gray.opacity(0.4) : tint.opacity(0.3),
          in: RoundedRectangle(cornerRadius: 16))
    }
    .frame(maxWidth: .infinity, alignment: Alignment(horizontal: alignment, vertical: .center))
    .padding(message.fromUser ? .leading : .trailing, 16)
  }
}

/// The bot's side of the thread while it works on a reply: a bubble with pulsing dots.
private struct WatchTypingBubble: View {
  let tint: Color
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    TimelineView(.animation(minimumInterval: 0.15, paused: reduceMotion)) { context in
      let phase = reduceMotion ? 0 : context.date.timeIntervalSinceReferenceDate * 2.4
      HStack(spacing: 4) {
        ForEach(0..<3, id: \.self) { index in
          let wave = (sin(phase - Double(index) * 0.9) + 1) / 2
          Circle()
            .frame(width: 6, height: 6)
            .opacity(0.35 + 0.65 * wave)
            .offset(y: -2 * wave)
        }
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 10)
      .background(tint.opacity(0.3), in: RoundedRectangle(cornerRadius: 16))
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement()
    .accessibilityLabel("Working")
  }
}

/// Renders the Markdown bots write with what a watch `Text` can show: inline styles, headings
/// as bold lines, bullets and code blocks.
enum WatchMarkdown {
  static func render(_ text: String) -> AttributedString {
    var result = AttributedString()
    var fence: String?
    var first = true
    for raw in text.split(separator: "\n", omittingEmptySubsequences: false) {
      var line = String(raw)
      let trimmed = line.trimmingCharacters(in: .whitespaces)
      if let open = fence, trimmed.hasPrefix(open) {
        fence = nil
        continue
      }
      if fence == nil, let open = ["```", "~~~"].first(where: trimmed.hasPrefix) {
        fence = open
        continue
      }
      // Table rows read as cells side by side; their divider lines add nothing.
      if fence == nil, trimmed.hasPrefix("|") {
        if trimmed.allSatisfy({ "|-: ".contains($0) }) { continue }
        line = trimmed.trimmingCharacters(in: CharacterSet(charactersIn: "| "))
          .components(separatedBy: "|")
          .map { $0.trimmingCharacters(in: .whitespaces) }
          .joined(separator: "  ")
      }
      if !first { result += AttributedString("\n") }
      first = false
      if fence != nil {
        var code = AttributedString(line)
        code.font = Font.system(.footnote, design: .monospaced)
        result += code
        continue
      }
      var heading = false
      if let marker = line.range(of: #"^#{1,6}\s+"#, options: .regularExpression) {
        line.removeSubrange(marker)
        if let closing = line.range(of: #"\s+#+\s*$"#, options: .regularExpression) {
          line.removeSubrange(closing)
        }
        heading = true
      } else if let marker = line.range(of: #"^\s*[-*+]\s+"#, options: .regularExpression) {
        let indent = line[marker].prefix { $0 == " " }
        line.replaceSubrange(marker, with: indent + "• ")
      }
      var part =
        (try? AttributedString(
          markdown: line, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
        ?? AttributedString(line)
      if heading { part.font = Font.headline }
      result += part
    }
    return result
  }
}

enum WatchDate {
  static func parse(_ value: String) -> Date? {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = formatter.date(from: value) { return date }
    formatter.formatOptions = [.withInternetDateTime]
    return formatter.date(from: value)
  }

  static func label(_ date: Date) -> String {
    Calendar.current.isDateInToday(date)
      ? date.formatted(date: .omitted, time: .shortened)
      : date.formatted(.dateTime.month(.defaultDigits).day())
  }
}

private extension Color {
  static func isLight(hex: String) -> Bool {
    guard let value = UInt32(hex.dropFirst(), radix: 16) else { return false }
    let components = [16, 8, 0].map { Double((value >> $0) & 0xFF) / 255 }
    return 0.299 * components[0] + 0.587 * components[1] + 0.114 * components[2] > 0.6
  }
}

private struct WatchReview: View {
  let prompt: WatchPrompt
  @Binding var busy: Bool
  let submit: (String) -> Task<Void, Error>?
  @Environment(\.dismiss) private var dismiss
  @State private var answer = ""
  @State private var saving = false
  @State private var failure: WatchFailure?

  var body: some View {
    List {
      if prompt.kind == .phone {
        Text("Review this request in Rakazo on your iPhone.")
      } else {
        Text(prompt.title).font(.headline)
        if let detail = prompt.detail, !detail.isEmpty { Text(detail) }
        if let failure { Text(failure.label) }
        if failure != .rejected && failure != .answerUnconfirmed {
          if prompt.options.isEmpty {
            TextField("Answer", text: $answer)
            Button("Send") { save(answer) }
              .disabled(busy || saving || answer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          } else {
            ForEach(prompt.options) { option in
              Button(option.label, role: prompt.kind == .approval && option.id == "deny" ? .destructive : nil) {
                save(option.id)
              }.disabled(busy || saving)
            }
          }
        }
      }
    }
    .navigationTitle(prompt.kind == .approval ? "Approval" : "Request")
  }

  private func save(_ answer: String) {
    guard !saving, let submission = submit(answer) else { return }
    saving = true
    Task {
      defer { saving = false }
      do { try await submission.value; dismiss() }
      catch { failure = error as? WatchFailure ?? .unavailable }
    }
  }
}

extension WatchFailure {
  var label: LocalizedStringKey {
    switch self {
    case .unlockPhone: "Unlock your iPhone, then refresh."
    case .signIn: "Sign in to Rakazo on your iPhone."
    case .consent: "Review AI data sharing on your iPhone."
    case .unavailable: "Can’t reach Rakazo on your iPhone. Try again."
    case .reload: "Return to Chats and refresh."
    case .rejected: "This request has changed. Go back and refresh."
    case .sendRejected: "Couldn’t send this message."
    case .sendUnconfirmed: "Send unconfirmed. Refresh before trying again."
    case .answerUnconfirmed: "Answer unconfirmed. Go back and refresh."
    case .noVoice: "Voice messages aren’t set up."
    case .voiceFailed: "Couldn’t transcribe. Try again."
    case .voiceAccount: "Check Voice settings on your iPhone."
    case .microphone: "Allow Microphone for Rakazo in Settings."
    }
  }
}
