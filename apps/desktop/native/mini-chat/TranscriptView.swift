import SwiftUI

struct TranscriptView: View {
  let chat: Conversation
  let thread: Transcript
  let rows: TranscriptRows
  let send: SendFlight
  // Already interpolated for this frame. Animating the content height itself
  // would leave the scroll position behind when a send changes it too.
  let composerGrowth: CGFloat
  let movingID: String?
  let excerptHeight: CGFloat?
  let followLatest: Bool
  @State private var arrived = false
  @State private var releasing: Date?
  // The first mounted message. Scrolling up moves it back through the history.
  @State private var firstID: String?
  @State private var position = ScrollPosition(edge: .bottom)

  private struct Top: Equatable {
    let id: String?
    let older: Bool
  }

  private struct Viewport: Equatable {
    let top: Top
    let height: CGFloat
    let space: CGFloat
    let offset: CGFloat

    var atBottom: Bool { offset + space >= height - 1 }
  }

  var body: some View {
    let messages = rows.messages
    let latestPage = rows.start(before: messages.count)
    let start = min(latestPage, messages.firstIndex { $0.id == firstID } ?? latestPage)
    let top = Top(
      id: messages[start...].first?.id,
      older: start == 0 && thread.hasMore && chat.thread?.key == thread.key)
    let footer = MenuFlight.chatFooter + composerGrowth
    let bottomInset = footer + 1
    let sending = rows.sendingID
    let leaveRoom =
      thread.running || rows.awaitingEcho || (sending != nil && sending == messages.last?.id)
    let viewportHeight = sending == nil ? 0 : chat.flight.transcriptHeight
    let typingSpace = sending != nil && chat.departure?.wasRunning == false ? send.rise : 1
    return ScrollView {
      // A lazy stack guesses the heights it has not measured. Each correction
      // moves the page, so mount fewer rows instead and lay all of them out.
      VStack(spacing: 0) {
        if top.older {
          if let failure = chat.olderError {
            Text(verbatim: failure).font(.callout).foregroundStyle(.secondary).padding(.bottom, 10)
          }
          Button(chat.olderError == nil ? chat.labels.older : chat.labels.retry) {
            chat.older(thread)
          }
          .disabled(chat.loadingOlder)
          .padding(.bottom, 10)
        }
        ForEach(messages[start...]) { message in
          let latest = message.id == messages.last?.id
          let departing = sending == message.id
          let start =
            latest && !arrived && !message.outgoing && movingID == nil
              && message.images == nil && message.files == nil && !thread.running
            ? excerptHeight : nil
          MessageRow(
            chat: chat, key: thread.key, message: message,
            moving: movingID == message.id, excerptHeight: start,
            departure: departing ? send : nil, limit: departing ? viewportHeight : 0
          )
          .transition(message.outgoing ? .identity : .opacity.combined(with: .offset(y: 12)))
        }
        // Lift the row and make room for a reply in one motion. The dots
        // appear only once the bot actually starts working.
        TimelineView(.animation(paused: releasing == nil)) { tick in
          let elapsed = releasing.map { tick.date.timeIntervalSince($0) } ?? 1
          let remaining = pow(max(0, 1 - max(0, elapsed) / 0.24), 2)
          Color.clear
            .frame(height: 43 * (leaveRoom ? typingSpace : remaining))
            .overlay(alignment: .leading) {
              if thread.running {
                Image(systemName: "ellipsis")
                  .symbolEffect(
                    .variableColor.iterative, options: .repeating,
                    isActive: chat.isReading(thread.key) && !chat.reduceMotion
                  )
                  .padding(.horizontal, 15)
                  .frame(height: 33)
                  .background(.background.opacity(0.4), in: Capsule())
                  .accessibilityLabel(chat.labels.typing)
                  .padding(.bottom, 10)
                  .transition(.opacity)
              }
            }
            .animation(chat.reduceMotion ? nil : .easeOut(duration: 0.18), value: thread.running)
            .opacity(typingSpace)
            .clipped()
            .onChange(of: remaining == 0) { _, done in
              if done { releasing = nil }
            }
        }
        .onChange(of: leaveRoom) { _, needed in
          releasing = !needed && messages.last?.outgoing == true && !chat.reduceMotion ? .now : nil
        }
        if let failure = chat.draft(thread.key).error {
          Text(verbatim: failure).font(.callout).foregroundStyle(.red).padding(.bottom, 10)
          if chat.draft(thread.key).imageRefused {
            Button(chat.labels.sendAsFile) { chat.send(thread.key, asFile: true) }
              .buttonStyle(.glass)
              .padding(.bottom, 10)
          }
        }
        // Use the same one-point tolerance as scroll gestures. Text passing
        // behind the composer alone must not trigger a read receipt.
        Color.clear.frame(height: bottomInset)
          .onScrollVisibilityChange(threshold: 1 - 1 / bottomInset) { visible in
            if visible { chat.read(thread) }
          }
          .id(chat.stage == .chat && chat.thread?.key == thread.key ? thread.displayedSeq : nil)
      }
      .padding(.top, MenuFlight.chatFade)
    }
    .contentMargins(.top, MenuFlight.chatHeader, for: .scrollIndicators)
    .contentMargins(.bottom, footer, for: .scrollIndicators)
    .onAppear {
      firstID = top.id
      withAnimation(chat.reduceMotion ? nil : .easeOut(duration: 0.16)) { arrived = true }
    }
    .scrollPosition($position)
    .defaultScrollAnchor(.bottom, for: .initialOffset)
    .defaultScrollAnchor(.bottom, for: .alignment)
    .defaultScrollAnchor(chat.swipe.atBottom(thread.key) ? .bottom : nil, for: .sizeChanges)
    .transformEnvironment(\.verticalScrollIndicatorVisibility) {
      if releasing != nil { $0 = .never }
    }
    .onChange(of: rows.awaitingEcho) { _, sending in
      if sending { returnToLatest() }
    }
    .onChange(of: followLatest) { _, follow in
      if follow { returnToLatest() }
    }
    // A fast reversal can select the page before its exit animation finishes.
    .onChange(of: chat.stage == .chat && chat.active.key == thread.key) { _, selected in
      if selected { returnToLatest() }
      if chat.swipe.atBottom(thread.key) { firstID = messages[latestPage...].first?.id }
    }
    .onDisappear { chat.swipe.setAtBottom(true, for: thread.key) }
    .onScrollGeometryChange(for: Viewport.self) { geometry in
      Viewport(
        top: top, height: geometry.contentSize.height, space: geometry.containerSize.height,
        offset: geometry.visibleRect.minY)
    } action: { previous, current in
      let resized = previous.height != current.height || previous.space != current.space
      if current.atBottom {
        chat.swipe.setAtBottom(true, for: thread.key)
      } else if position.isPositionedByUser && !resized && chat.isReading(thread.key) {
        chat.swipe.setAtBottom(false, for: thread.key)
      } else if chat.swipe.atBottom(thread.key) {
        // Only the reader leaves the end. Scaling the sheet as it arrives also
        // shifts the page a little.
        returnToLatest()
        return
      } else if previous.top != current.top {
        // Keep the reader's place when earlier messages arrive above it. The
        // page moves one layout later, so look for more only after that.
        let offset = max(0, current.offset + current.height - previous.height)
        if abs(offset - current.offset) > 1 {
          position.scrollTo(y: offset)
          return
        }
      }
      if start > 0 && current.offset < current.space && chat.stage == .chat
        && chat.active.key == thread.key
      {
        firstID = messages[rows.start(before: start)].id
      }
    }
  }

  private func returnToLatest() {
    chat.swipe.setAtBottom(true, for: thread.key)
    withTransaction(Transaction(animation: nil)) { position.scrollTo(edge: .bottom) }
  }
}

private struct MessageRow: View {
  let chat: Conversation
  let key: ConversationKey
  let message: Message
  let moving: Bool
  let excerptHeight: CGFloat?
  let departure: SendFlight?
  let limit: CGFloat

  @ViewBuilder var body: some View {
    if let departure {
      SendSlot(fraction: departure.rise, limit: limit) { bubble.padding(.bottom, 10) }
    } else if let excerptHeight {
      bubble
        .visualEffect { content, geometry in
          let height = min(
            geometry.size.height,
            (geometry.bounds(of: .scrollView)?.height ?? geometry.size.height) - MenuFlight.padding)
          return content.offset(y: max(0, height - excerptHeight))
        }
        .padding(.bottom, 10)
    } else {
      bubble.padding(.bottom, 10)
    }
  }

  private var bubble: some View {
    let alignment: Alignment = message.outgoing ? .trailing : .leading
    return VStack(alignment: message.outgoing ? .trailing : .leading, spacing: 5) {
      // Attachments fly in with the message. Until then they only hold its space.
      let flying = departure != nil
      Group {
        ForEach(Array(message.attachments(in: key).enumerated()), id: \.element) { index, key in
          MessageImage(
            chat: chat, key: key, active: chat.showsTranscript, alignment: alignment,
            slot: flying ? Message.pictureSlot(index) : nil)
        }
        ForEach(Array((message.files ?? []).enumerated()), id: \.offset) { index, name in
          Button(action: chat.open) { FileTile(name: name) }
            .buttonStyle(.plain)
            .help(chat.labels.open)
            .anchorPreference(key: BubbleBounds.self, value: .bounds) {
              .init(landed: flying ? [Message.fileSlot(index): $0] : [:])
            }
        }
      }
      .opacity(flying ? 0 : 1)
      if message.overflow == true {
        Button(chat.labels.open) { chat.open() }.buttonStyle(.glass)
      } else if !message.text.isEmpty {
        let text = Text(verbatim: message.text)
          .textSelection(.enabled)
          .modifier(MessageBubble(outgoing: message.outgoing))
        if moving || departure != nil {
          text.anchorPreference(key: BubbleBounds.self, value: .bounds) {
            .init(message: moving ? $0 : nil, outgoing: departure != nil ? $0 : nil)
          }
          .hidden()
        } else {
          text
        }
      }
    }
    .frame(maxWidth: MessageBubble.width, alignment: alignment)
    .frame(maxWidth: .infinity, alignment: alignment)
  }
}

struct BubbleText: ViewModifier {
  let outgoing: Bool

  func body(content: Content) -> some View {
    content
      .lineLimit(nil)
      .font(.system(size: 14))
      .lineSpacing(3)
      .fixedSize(horizontal: false, vertical: true)
      .foregroundStyle(outgoing ? Color(nsColor: .textBackgroundColor) : .primary)
  }
}

struct MessageBubble: ViewModifier {
  static let width: CGFloat = 255
  static let horizontal: CGFloat = 13
  static let vertical: CGFloat = 9
  static let fill = Color.primary.opacity(0.93)
  let outgoing: Bool
  @Environment(\.colorScheme) private var scheme

  func body(content: Content) -> some View {
    content
      .modifier(BubbleText(outgoing: outgoing))
      .padding(.vertical, Self.vertical)
      .padding(.horizontal, Self.horizontal)
      .background {
        let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
        if outgoing {
          shape.fill(Self.fill)
        } else {
          shape.fill(.background.opacity(scheme == .dark ? 0.4 : 0.55))
        }
      }
  }
}
