import SwiftUI

struct BotAvatar: View {
  let bot: Bot
  @State private var image: NSImage?

  var body: some View {
    Group {
      if let image, bot.photo == true {
        Image(nsImage: image).resizable().scaledToFill()
          .frame(width: 40, height: 40)
          .clipShape(Circle())
          .overlay(Circle().strokeBorder(.primary.opacity(0.18), lineWidth: 1))
      } else if let image {
        Image(nsImage: image).resizable().scaledToFit()
      } else {
        Image(systemName: "bubble.left.and.text.bubble.right.fill")
          .resizable().scaledToFit().padding(6)
      }
    }
    .frame(width: 40, height: 40)
    .accessibilityHidden(true)
    .task(id: bot.icon) {
      guard let icon = bot.icon, let comma = icon.firstIndex(of: ","),
        let bytes = Data(base64Encoded: String(icon[icon.index(after: comma)...]))
      else {
        image = nil
        return
      }
      if bot.photo == true {
        let thumbnail = await Task.detached(priority: .userInitiated) {
          AvatarThumbnail.decode(bytes)
        }.value
        guard !Task.isCancelled else { return }
        image = thumbnail.map { NSImage(cgImage: $0, size: .zero) }
      } else if icon.hasPrefix("data:image/svg+xml;base64,")
        || icon.hasPrefix("data:image/png;base64,")
      {
        image = NSImage(data: bytes)
      } else {
        image = nil
      }
    }
  }
}

struct BotStrip: View {
  let chat: Conversation
  let top: CGFloat
  let origin: CGPoint
  let flight: MenuFlight
  let previewPosition: CGFloat
  @State private var hovered: String?

  var body: some View {
    let compact = flight.expansion == 0
    let position = compact ? previewPosition : chat.swipe.position
    ZStack(alignment: .top) {
      MenuBackdrop(flight: flight).offset(x: origin.x, y: origin.y - 11)
      ZStack {
        ForEach(Array(chat.bots.enumerated()), id: \.element.id) { index, bot in
          let distance = CGFloat(index) - position
          item(bot, compact: compact)
            .modifier(StripPosition(distance: compact ? 0 : distance))
            .opacity(compact ? max(0, 1 - abs(distance)) : 1)
            .blendMode(compact ? .plusLighter : .normal)
            .transaction { if compact { $0.animation = nil } }
        }
      }
      .compositingGroup()
      .frame(width: Stage.chat.width, height: 72)
      .padding(.top, top)
      .frame(width: 410)
      .mask {
        ZStack {
          StripFade(position: position, last: CGFloat(chat.bots.count - 1))
            .frame(width: Stage.chat.width)
          // The menu item can be closer to the edge of the screen than the panel.
          Rectangle().frame(width: 46).offset(x: origin.x * (1 - flight.sideways))
        }
      }
    }
    .allowsHitTesting(chat.stage == .chat)
    .accessibilityHidden(chat.stage != .chat)
  }

  private func item(_ bot: Bot, compact: Bool) -> some View {
    let active = compact || chat.active.id == bot.id
    let travel = active ? flight.travel : 1
    let portrait = active ? flight.portrait(logo: bot.logo == true) : 1
    let size = active ? flight.size : 40
    // Keep the same image, decoded state, scale and position all the way
    // from the status item to the button. There is no second landing image.
    return ZStack {
      Button {
        chat.present(.chat, bot: bot)
      } label: {
        Text(verbatim: bot.name)
          .font(.system(size: 13, weight: .semibold))
          .lineLimit(1)
          .offset(y: 21.5)
          .frame(width: 72, height: 70)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .help(bot.name)
      .accessibilityValue(bot.unread ? chat.labels.unread : "")
      .accessibilityAddTraits(active ? .isSelected : [])
      .onHover { over in
        if over { hovered = bot.id } else if hovered == bot.id { hovered = nil }
      }
      .opacity(flight.row)

      ZStack {
        if active {
          MenuMark()
            .scaleEffect(size / 18)
            .opacity(1 - portrait)
            .transition(.identity)
        }
        BotAvatar(bot: bot)
          .scaleEffect(size / 40)
          .opacity(portrait)
          .blendMode(.plusLighter)
      }
      .compositingGroup()
      .shadow(color: .black.opacity(0.16 * travel), radius: 3, y: 2)
      .scaleEffect(hovered == bot.id && chat.stage == .chat ? 1 + 0.07 * flight.row : 1)
      .animation(chat.motion, value: hovered)
      .overlay(alignment: .topTrailing) {
        if bot.unread {
          Circle().fill(.primary).frame(width: 8, height: 8).offset(x: 5, y: 1)
            .opacity(flight.row * flight.arrow)
        }
      }
      .offset(
        x: active ? origin.x * (1 - flight.sideways) : 0,
        y: -9.5 + (origin.y - top - 29.5) * (1 - travel)
      )
      .opacity(active ? 1 : flight.row)
      .allowsHitTesting(false)
    }
  }
}

private struct StripPosition: ViewModifier, Animatable {
  var distance: CGFloat
  nonisolated var animatableData: CGFloat {
    get { distance }
    set { distance = newValue }
  }

  func body(content: Content) -> some View {
    let emphasis = max(0, 1 - abs(distance))
    content
      .scaleEffect(0.8 + 0.2 * emphasis)
      .opacity(0.82 + 0.18 * emphasis)
      .offset(x: distance * PanelSwipe.pitch, y: 3)
  }
}

private struct StripFade: View, Animatable {
  var position: CGFloat
  let last: CGFloat
  nonisolated var animatableData: CGFloat {
    get { position }
    set { position = newValue }
  }

  private func edge(_ slots: CGFloat) -> Color {
    let overflow = (slots + 0.4) * PanelSwipe.pitch - Stage.chat.width / 2
    return .black.opacity(1 - min(1, max(0, overflow / 40)))
  }

  var body: some View {
    LinearGradient(
      stops: [
        .init(color: edge(position), location: 0),
        .init(color: .black, location: 0.19),
        .init(color: .black, location: 0.81),
        .init(color: edge(last - position), location: 1),
      ], startPoint: .leading, endPoint: .trailing)
  }
}
