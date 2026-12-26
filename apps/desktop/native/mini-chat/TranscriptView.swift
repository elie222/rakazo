import SwiftUI

struct TranscriptView: View {
  let chat: Conversation
  let thread: Transcript
  let movingID: String?
  let excerptHeight: CGFloat?
  let followLatest: Bool
  @State private var position = ScrollPosition(idType: String.self)
  @State private var arrived = false

  private struct Viewport: Equatable {
    let firstID: String?
    let height: CGFloat
    let atBottom: Bool
  }

  var body: some View {
    let firstID = thread.messages.first?.id
    ScrollView {
      // Pages are bounded. Measuring every row keeps the scroll range and
      // the read marker stable when one reply is taller than the viewport.
      VStack(spacing: 10) {
        if thread.hasMore && chat.thread?.key == thread.key {
          if let failure = chat.olderError {
            Text(verbatim: failure).font(.callout).foregroundStyle(.secondary)
          }
          Button(chat.olderError == nil ? chat.labels.older : chat.labels.retry) {
            chat.older(thread)
          }
          .disabled(chat.loadingOlder)
        }
        ForEach(thread.messages) { message in
          let latest = message.id == thread.messages.last?.id
          let start =
            latest && !arrived && !message.outgoing && movingID == nil
              && message.images == nil && !thread.running ? excerptHeight : nil
          bubble(message)
            .visualEffect { content, geometry in
              let height = min(
                geometry.size.height,
                (geometry.bounds(of: .scrollView)?.height ?? geometry.size.height) - 11)
              return content.offset(y: max(0, height - (start ?? height)))
            }
        }
        if thread.running {
          Image(systemName: "ellipsis")
            .symbolEffect(
              .variableColor.iterative, options: .repeating, isActive: !chat.reduceMotion
            )
            .padding(.horizontal, 15)
            .frame(height: 33)
            .background(.background.opacity(0.4), in: Capsule())
            .accessibilityLabel(chat.labels.typing)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        if let failure = chat.draft(thread.key).error {
          Text(verbatim: failure).font(.callout).foregroundStyle(.red)
        }
        // A fresh end marker must actually enter the visible transcript for each read receipt.
        Color.clear.frame(height: 1)
          .onScrollVisibilityChange { visible in
            if visible { chat.read(thread) }
          }
          .id(chat.stage == .chat && chat.thread?.key == thread.key ? thread.displayedSeq : nil)
      }
      .scrollTargetLayout()
      .padding(.top, 12)
    }
    .onAppear {
      withAnimation(chat.reduceMotion ? nil : .easeOut(duration: 0.16)) { arrived = true }
    }
    .defaultScrollAnchor(.bottom, for: .initialOffset)
    .defaultScrollAnchor(.bottom, for: .alignment)
    .scrollPosition($position)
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
      // Anchor to the user's visible message while paging. Follow a growing reply
      // even when streaming changes its height without changing its ID.
      if previous.atBottom && !current.atBottom && current.height > previous.height,
        previous.firstID == current.firstID, !chat.loadingOlder
      {
        position.scrollTo(edge: .bottom)
      }
    }
    .mask {
      LinearGradient(
        stops: [
          .init(color: .clear, location: 0), .init(color: .black, location: 0.03),
          .init(color: .black, location: 0.98), .init(color: .clear, location: 1),
        ], startPoint: .top, endPoint: .bottom)
    }
  }

  private func returnToLatest() {
    guard !chat.swipe.atBottom(thread.key) else { return }
    withTransaction(Transaction(animation: nil)) { position.scrollTo(edge: .bottom) }
  }

  private func bubble(_ message: Message) -> some View {
    let alignment: Alignment = message.outgoing ? .trailing : .leading
    return VStack(alignment: message.outgoing ? .trailing : .leading, spacing: 5) {
      ForEach(message.images ?? [], id: \.self) { artifact in
        let key = ImageKey(
          botId: thread.botId, threadId: thread.threadId,
          messageId: message.id, artifactId: artifact)
        InlineImage(chat: chat, key: key)
      }
      if message.overflow == true {
        Button(chat.labels.open) { chat.open() }.buttonStyle(.glass)
      } else if !message.text.isEmpty {
        Text(verbatim: message.text)
          .textSelection(.enabled)
          .modifier(MessageBubble(outgoing: message.outgoing))
          .anchorPreference(key: BubbleBounds.self, value: .bounds) {
            .init(message: movingID == message.id ? $0 : nil)
          }
          .opacity(movingID == message.id ? 0 : 1)
      }
    }
    .frame(maxWidth: MessageBubble.width, alignment: alignment)
    .frame(maxWidth: .infinity, alignment: alignment)
    .transition(.opacity.combined(with: .offset(y: 12)))
  }
}

struct InlineImage: View {
  let chat: Conversation
  let key: ImageKey
  var compact = false
  @State private var visible = false

  var body: some View {
    let live =
      (compact ? chat.stage != .chat : chat.stage == .chat) && chat.active.id == key.botId
      && ((chat.stage == .preview && compact)
        || (chat.thread?.botId == key.botId && chat.thread?.threadId == key.threadId))
    MessageImage(source: chat.source(for: key), labels: chat.labels, open: chat.open)
      .onScrollVisibilityChange(threshold: 0.01) { visible = $0 }
      .onChange(of: visible && live ? chat.stage : .hidden, initial: true) { _, stage in
        chat.displayImage(key, visible: stage != .hidden)
      }
      .onDisappear { chat.displayImage(key, visible: false) }
  }
}

struct MessageBubble: ViewModifier {
  static let width: CGFloat = 255
  let outgoing: Bool
  @Environment(\.colorScheme) private var scheme

  func body(content: Content) -> some View {
    content
      .lineLimit(nil)
      .font(.system(size: 14))
      .lineSpacing(3)
      .fixedSize(horizontal: false, vertical: true)
      .padding(.vertical, 9)
      .padding(.horizontal, 13)
      .foregroundStyle(outgoing ? Color(nsColor: .textBackgroundColor) : .primary)
      .background {
        let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
        if outgoing {
          shape.fill(.primary.opacity(0.93))
        } else {
          shape.fill(.background.opacity(scheme == .dark ? 0.4 : 0.55))
        }
      }
  }
}
