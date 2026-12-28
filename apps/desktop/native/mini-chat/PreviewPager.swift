import SwiftUI

// Both endpoints stay in layout while a single bubble travels above the scroll clip.
struct BubbleBounds: PreferenceKey {
  struct Value {
    var preview: SwiftUI.Anchor<CGRect>?
    var message: SwiftUI.Anchor<CGRect>?
    var composer: SwiftUI.Anchor<CGRect>?
    var field: SwiftUI.Anchor<CGRect>?
    var outgoing: SwiftUI.Anchor<CGRect>?
    // Attachments in the composer, and where they land in the sent message.
    var tiles: [String: SwiftUI.Anchor<CGRect>] = [:]
    var landed: [String: SwiftUI.Anchor<CGRect>] = [:]
  }

  static var defaultValue: Value { Value() }
  static func reduce(value: inout Value, nextValue: () -> Value) {
    let next = nextValue()
    value.preview = next.preview ?? value.preview
    value.message = next.message ?? value.message
    value.composer = next.composer ?? value.composer
    value.field = next.field ?? value.field
    value.outgoing = next.outgoing ?? value.outgoing
    value.tiles.merge(next.tiles) { $1 }
    value.landed.merge(next.landed) { $1 }
  }
}

struct PreviewPager: View {
  let chat: Conversation
  let flight: MenuFlight

  var body: some View {
    let pages = chat.botWindow(around: flight.position, radius: 1.5)
    ZStack(alignment: .top) {
      ForEach(pages, id: \.element.key) { index, bot in
        let distance = CGFloat(index) - flight.position
        let active = bot.id == chat.active.id
        PreviewPage(chat: chat, bot: bot, flight: flight, active: active)
          .offset(x: distance * flight.width)
          .opacity(1 - pow(min(1, abs(Double(distance))), 4))
          .allowsHitTesting(active && abs(distance) < 0.5)
          .accessibilityHidden(!active)
      }
    }
    .frame(width: flight.width, height: flight.height - flight.composerSpace, alignment: .top)
    .mask {
      LinearGradient(
        stops: [
          .init(color: .clear, location: 0), .init(color: .black, location: 0.04),
          .init(color: .black, location: 0.96), .init(color: .clear, location: 1),
        ], startPoint: .leading, endPoint: .trailing
      )
      .mask {
        VStack(spacing: 0) {
          HStack(spacing: 0) {
            Color.black
            LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing)
              .frame(width: 14)
          }
          .frame(height: 30)
          .padding(.trailing, 36)
          Color.black
          LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom)
            .frame(height: 10)
        }
      }
    }
    .overlay(alignment: .topTrailing) {
      Image(systemName: "chevron.down")
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(.secondary)
        .padding(.top, 13).padding(.trailing, 20)
        .opacity(flight.summary)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
  }
}

private struct PreviewPage: View {
  let chat: Conversation
  let bot: Bot
  let flight: MenuFlight
  let active: Bool
  @State private var edges = Edges()

  private struct Measurement: Equatable {
    let height: CGFloat
    let loaded: Bool
  }

  private struct Edges: Equatable {
    var top = true
    var bottom = true
  }

  var body: some View {
    let preview = chat.preview(for: bot)
    let message = preview.message
    let outgoing = message?.outgoing == true
    let alignment: Alignment = outgoing ? .trailing : .leading
    let text = preview.text
    VStack(alignment: .leading, spacing: MenuFlight.titleSpacing) {
      Text(verbatim: bot.name)
        .font(.system(size: 13, weight: .semibold))
        .lineLimit(1)
        .padding(.leading, 8)
        .padding(.trailing, 26)
        .frame(height: MenuFlight.titleHeight)
        .opacity(flight.summary)
      ScrollView {
        VStack(alignment: outgoing ? .trailing : .leading, spacing: 5) {
          if let notice = preview.notice {
            Text(verbatim: notice)
              .font(.callout)
              .fixedSize(horizontal: false, vertical: true)
              .padding(.horizontal, 8)
              .opacity(flight.summary)
          }
          if let message {
            ForEach(message.attachments(in: bot.key), id: \.self) { key in
              MessageImage(
                chat: chat, key: key, active: !chat.showsTranscript, alignment: alignment)
                .opacity(flight.summary)
            }
            ForEach(Array((message.files ?? []).enumerated()), id: \.offset) { _, name in
              FileTile(name: name).opacity(flight.summary)
            }
          }
          if !text.isEmpty {
            Text(verbatim: text)
              .modifier(MessageBubble(outgoing: outgoing))
              .anchorPreference(key: BubbleBounds.self, value: .bounds) {
                .init(preview: active ? $0 : nil)
              }
              .opacity(flight.expansion == 0 ? 1 : 0)
          }
        }
        .frame(maxWidth: MessageBubble.width, alignment: alignment)
        .frame(maxWidth: .infinity, alignment: alignment)
        .onGeometryChange(for: Measurement.self) {
          Measurement(height: ceil($0.size.height), loaded: preview.loaded)
        } action: { size in
          // Measure the content rather than the clipped viewport. Publish it
          // after the notification's presentation transaction has finished.
          Task { @MainActor in
            chat.measureSummary(
              max(MenuFlight.minPreviewHeight, size.height + MenuFlight.previewInsets),
              for: bot.key, loaded: size.loaded)
          }
        }
      }
      .scrollBounceBehavior(.basedOnSize)
      .frame(height: flight.previewHeight - MenuFlight.previewInsets)
      .onScrollGeometryChange(for: Edges.self) { geometry in
        Edges(
          top: geometry.visibleRect.minY <= 1,
          bottom: geometry.visibleRect.maxY >= geometry.contentSize.height - 1)
      } action: { _, new in
        edges = new
      }
      .onChange(of: active ? edges : nil, initial: true) { _, current in
        guard let current else { return }
        chat.swipe.previewAtTop = current.top
        chat.swipe.previewAtBottom = current.bottom
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, MenuFlight.padding)
    .frame(width: flight.width, alignment: .leading)
    .contentShape(Rectangle())
    .onTapGesture { expand() }
    .accessibilityAddTraits(.isButton)
    .accessibilityAction { expand() }
    .help(chat.labels.expand)
  }

  private func expand() {
    guard chat.active.key == bot.key else { return }
    if chat.preview(for: bot).message?.overflow == true {
      chat.open()
    } else {
      chat.present(.chat, focus: true)
    }
  }
}

struct TravelingBubble: View {
  let chat: Conversation
  let flight: MenuFlight
  let bounds: BubbleBounds.Value

  var body: some View {
    if flight.movingBubble, let start = bounds.preview {
      GeometryReader { geometry in
        let source = geometry[start]
        let target = bounds.message.map { geometry[$0] }
        let frame = flight.bubbleFrame(from: source, to: target)
        let preview = chat.preview(for: chat.active)
        Text(verbatim: preview.text)
          .modifier(MessageBubble(outgoing: preview.message?.outgoing == true))
          .frame(width: frame.width, alignment: .leading)
          .frame(height: frame.height, alignment: .topLeading)
          .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
          .offset(x: frame.minX, y: frame.minY)
          .opacity(target == nil ? 1 - pow(Double(flight.expansion), 8) : 1)
      }
      .mask {
        VStack(spacing: 0) {
          LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom)
            .frame(height: MenuFlight.padding * flight.expansion)
          Color.black
        }
        .padding(.top, flight.bubbleTop)
        .padding(.bottom, flight.composerSpace)
      }
      .allowsHitTesting(false)
      .accessibilityHidden(true)
    }
  }
}
