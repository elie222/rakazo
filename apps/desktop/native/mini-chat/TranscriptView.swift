import SwiftUI

struct TranscriptView: View {
  let chat: Conversation
  let thread: Transcript
  let rows: TranscriptRows
  let send: SendFlight
  let movingID: String?
  let excerptHeight: CGFloat?
  let followLatest: Bool
  @State private var position = ScrollPosition(idType: String.self)
  @State private var arrived = false
  @State private var releasing: Date?

  private struct Viewport: Equatable {
    let firstID: String?
    let height: CGFloat
    let atBottom: Bool
  }

  var body: some View {
    let messages = rows.messages
    let firstID = messages.first?.id
    let bottomInset = MenuFlight.chatFooter + 1
    let sending = rows.sendingID
    let leaveRoom =
      thread.running || rows.awaitingEcho || (sending != nil && sending == messages.last?.id)
    let viewportHeight = sending == nil ? 0 : chat.flight.transcriptHeight
    let typingSpace = sending != nil && chat.departure?.wasRunning == false ? send.rise : 1
    ScrollView {
      // Pages are bounded. Measuring every row keeps the scroll range and
      // the read marker stable when one reply is taller than the viewport.
      VStack(spacing: 0) {
        if thread.hasMore && chat.thread?.key == thread.key {
          if let failure = chat.olderError {
            Text(verbatim: failure).font(.callout).foregroundStyle(.secondary).padding(.bottom, 10)
          }
          Button(chat.olderError == nil ? chat.labels.older : chat.labels.retry) {
            chat.older(thread)
          }
          .disabled(chat.loadingOlder)
          .padding(.bottom, 10)
        }
        ForEach(messages) { message in
          let latest = message.id == messages.last?.id
          let departing = sending == message.id
          let start =
            latest && !arrived && !message.outgoing && movingID == nil
              && message.images == nil && !thread.running ? excerptHeight : nil
          SendSlot(
            fraction: departing ? send.rise : 1, limit: viewportHeight
          ) {
            bubble(message, departing: departing)
              .visualEffect { content, geometry in
                let height = min(
                  geometry.size.height,
                  (geometry.bounds(of: .scrollView)?.height ?? geometry.size.height)
                    - MenuFlight.padding)
                return content.offset(y: max(0, height - (start ?? height)))
              }
              .padding(.bottom, 10)
          }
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
                    .variableColor.iterative, options: .repeating, isActive: !chat.reduceMotion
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
        }
        // Use the same one-point tolerance as scroll gestures. Text passing
        // behind the composer alone must not trigger a read receipt.
        Color.clear.frame(height: bottomInset)
          .onScrollVisibilityChange(threshold: 1 - 1 / bottomInset) { visible in
            if visible { chat.read(thread) }
          }
          .id(chat.stage == .chat && chat.thread?.key == thread.key ? thread.displayedSeq : nil)
      }
      .scrollTargetLayout()
      .padding(.top, MenuFlight.chatHeader + 12)
    }
    .contentMargins(.top, MenuFlight.chatHeader, for: .scrollIndicators)
    .contentMargins(.bottom, MenuFlight.chatFooter, for: .scrollIndicators)
    .onAppear {
      withAnimation(chat.reduceMotion ? nil : .easeOut(duration: 0.16)) { arrived = true }
    }
    .defaultScrollAnchor(.bottom, for: .initialOffset)
    .defaultScrollAnchor(.bottom, for: .alignment)
    .defaultScrollAnchor(
      sending != nil || chat.stage == .preview ? .bottom : nil, for: .sizeChanges
    )
    .scrollPosition($position)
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
    }
    .onDisappear { chat.swipe.setAtBottom(true, for: thread.key) }
    .onScrollGeometryChange(for: Viewport.self) { geometry in
      Viewport(
        firstID: firstID, height: geometry.contentSize.height,
        atBottom:
          geometry.visibleRect.maxY >= geometry.contentSize.height - 1)
    } action: { previous, current in
      chat.swipe.setAtBottom(current.atBottom, for: thread.key)
      guard chat.active.key == thread.key else {
        if followLatest { returnToLatest() }
        return
      }
      // A passive preview has no user scroll position to preserve. Its first
      // snapshot may arrive while the sheet is still scaling into place.
      if chat.stage == .preview {
        returnToLatest()
        return
      }
      // Anchor to the user's visible message while paging. Follow a growing reply
      // even when streaming changes its height without changing its ID.
      if previous.atBottom && !current.atBottom && current.height > previous.height,
        previous.firstID == current.firstID, !chat.loadingOlder
      {
        position.scrollTo(edge: .bottom)
      }
    }
  }

  private func returnToLatest() {
    guard !chat.swipe.atBottom(thread.key) else { return }
    withTransaction(Transaction(animation: nil)) { position.scrollTo(edge: .bottom) }
  }

  private func bubble(_ message: Message, departing: Bool) -> some View {
    let alignment: Alignment = message.outgoing ? .trailing : .leading
    return VStack(alignment: message.outgoing ? .trailing : .leading, spacing: 5) {
      ForEach(message.attachments(in: thread.key), id: \.self) { key in
        MessageImage(chat: chat, key: key, active: chat.presentationStage == .chat)
      }
      if message.overflow == true {
        Button(chat.labels.open) { chat.open() }.buttonStyle(.glass)
      } else if !message.text.isEmpty {
        Text(verbatim: message.text)
          .textSelection(.enabled)
          .modifier(MessageBubble(outgoing: message.outgoing))
          .anchorPreference(key: BubbleBounds.self, value: .bounds) {
            .init(message: movingID == message.id ? $0 : nil, outgoing: departing ? $0 : nil)
          }
          .opacity(movingID == message.id || departing ? 0 : 1)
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
