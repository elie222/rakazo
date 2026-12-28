import SwiftUI

struct TranscriptPager: View {
  let chat: Conversation
  let flight: MenuFlight
  let send: SendFlight

  var body: some View {
    let position = chat.swipe.position
    // Keep visible tap targets mounted so their pages can animate from outside the clip.
    let pages = chat.botWindow(around: position, radius: 2.5)
    ZStack {
      ForEach(pages, id: \.element.key) { index, bot in
        let distance = min(1, max(-1, CGFloat(index) - position))
        let active = bot.id == chat.active.id
        let offset = (CGFloat(index) - flight.position) * PanelSwipe.pageWidth
        // Preserve the outgoing page until it clears the clip. A new drag can
        // bring it back before the previous spring has finished.
        let departing = abs(distance) == 1 && abs(offset) < MenuFlight.transcriptWidth
        TranscriptPage(
          chat: chat, bot: bot, movingBubble: active && flight.movingBubble,
          followLatest: !active && !departing,
          composerGrowth: active ? flight.composerGrowth : chat.growth(for: bot.key),
          send: active ? send : .settled
        )
        .frame(width: MenuFlight.transcriptWidth, height: flight.chatHeight)
        // Scaling an NSScrollView during the slide shifts its vertical offset.
        .opacity(1 - pow(abs(distance), 4))
        .offset(x: distance * PanelSwipe.pageWidth)
        .allowsHitTesting(active && distance == 0)
        .accessibilityHidden(!active || chat.thread == nil)
      }
    }
    .frame(width: MenuFlight.transcriptWidth, height: flight.chatHeight)
    .clipped()
    .frame(height: flight.height, alignment: .bottom)
    .clipped()
    .mask {
      VStack(spacing: 0) {
        Color.black
        LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom)
          .frame(height: 20)
        Color.clear.frame(height: MenuFlight.padding)
      }
    }
    .overlay(alignment: .top) {
      // Keep the glass rim outside the fade so it doesn't draw a bar.
      let height = MenuFlight.chatFade
      let margin: CGFloat = 32
      Color.clear
        .frame(width: flight.width + 2 * margin, height: height + 2 * margin)
        .glassEffect(.regular, in: Rectangle())
        .frame(width: flight.width, height: height)
        .mask {
          LinearGradient(
            stops: [
              .init(color: .black, location: 0.6), .init(color: .black.opacity(0.6), location: 0.75),
              .init(color: .black.opacity(0.2), location: 0.88), .init(color: .clear, location: 1),
            ], startPoint: .top, endPoint: .bottom)
        }
        .allowsHitTesting(false)
    }
    .opacity(flight.messages)
  }
}

private struct TranscriptPage: View {
  let chat: Conversation
  let bot: Bot
  let movingBubble: Bool
  let followLatest: Bool
  let composerGrowth: CGFloat
  let send: SendFlight
  @State private var excerptHeight: CGFloat?

  var body: some View {
    if bot.id == chat.active.id, let error = chat.error {
      VStack {
        Text(verbatim: error).multilineTextAlignment(.center).lineLimit(8)
        Button(chat.labels.retry) { chat.requestThread() }
      }
    } else if let thread = chat.page(for: bot) {
      let rows = chat.rows(for: thread)
      if rows.messages.isEmpty && !thread.running && !thread.hasMore
        && chat.draft(thread.key).error == nil
      {
        Text(chat.labels.empty).foregroundStyle(.secondary)
      } else {
        TranscriptView(
          chat: chat, thread: thread,
          rows: rows, send: send, composerGrowth: composerGrowth,
          movingID: movingBubble ? chat.preview(for: bot).message?.id : nil,
          excerptHeight: excerptHeight, followLatest: followLatest
        )
        .transition(.identity)
      }
    } else if !chat.preview(for: bot).text.isEmpty {
      // A click can beat the first snapshot. Land on the excerpt until the
      // real message arrives, without drawing it under the moving bubble.
      ScrollView {
        Text(verbatim: chat.preview(for: bot).text)
          .modifier(MessageBubble(outgoing: false))
          .onGeometryChange(for: CGFloat.self) {
            $0.size.height
          } action: {
            excerptHeight = $0
          }
          .anchorPreference(key: BubbleBounds.self, value: .bounds) {
            .init(message: movingBubble ? $0 : nil)
          }
          .opacity(movingBubble ? 0 : 1)
          .frame(maxWidth: MessageBubble.width, alignment: .leading)
          .padding(.top, MenuFlight.chatHeader)
          .padding(.bottom, MenuFlight.chatFooter + MenuFlight.padding)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
      .defaultScrollAnchor(.bottom, for: .initialOffset)
      .defaultScrollAnchor(.bottom, for: .alignment)
      .transition(.identity)
    } else {
      ProgressView().controlSize(.small).accessibilityLabel(chat.labels.loading)
        .transition(.opacity)
    }
  }
}
