import AppIntents
import ImageIO
import SwiftUI
import WidgetKit

@main
struct RakazoWatchWidgets: WidgetBundle {
  var body: some Widget {
    ChatComplication()
    if #available(watchOS 26.0, *) {
      TalkToBotControl()
    }
  }
}

/// A watch face complication for one bot: a tap opens its chat and starts listening. Without a bot
/// it opens the app.
struct ChatComplication: Widget {
  var body: some WidgetConfiguration {
    AppIntentConfiguration(
      kind: WatchShelf.complicationKind, intent: ChatComplicationIntent.self,
      provider: ChatComplicationProvider()
    ) { entry in
      ChatComplicationView(chat: entry.chat, image: entry.image)
        .containerBackground(.clear, for: .widget)
    }
    .configurationDisplayName("Bot")
    .supportedFamilies([.accessoryCircular, .accessoryCorner, .accessoryInline, .accessoryRectangular])
  }
}

struct ChatComplicationIntent: WidgetConfigurationIntent {
  static let title: LocalizedStringResource = "Bot"

  @Parameter(title: "Bot") var bot: ChatEntity?

  init() {}
  init(bot: ChatEntity) { self.bot = bot }
}

/// Action Button and Control Center run this. Pick a bot once, then a press starts listening.
@available(watchOS 26.0, *)
struct TalkToBotControl: ControlWidget {
  var body: some ControlWidgetConfiguration {
    AppIntentControlConfiguration(
      kind: WatchShelf.talkControlKind, intent: TalkToBotControlConfiguration.self
    ) { configuration in
      ControlWidgetButton(action: TalkToBotControlIntent(bot: configuration.bot)) {
        Label(configuration.bot?.chat.name ?? "Talk to Bot", systemImage: "mic.fill")
      }
    }
    .displayName("Talk to Bot")
    .description("Open a bot and start listening.")
    .promptsForUserConfiguration()
  }
}

@available(watchOS 26.0, *)
struct TalkToBotControlConfiguration: ControlConfigurationIntent {
  static let title: LocalizedStringResource = "Talk to Bot"
  static let isDiscoverable = false

  @Parameter(title: "Bot") var bot: ChatEntity?
}

struct ChatComplicationEntry: TimelineEntry {
  let date: Date
  let chat: WatchShelfChat?
  /// The bot's picture at the size this complication shows it: a larger image fails to draw.
  var image: UIImage?
}

struct ChatComplicationProvider: AppIntentTimelineProvider {
  func placeholder(in context: Context) -> ChatComplicationEntry {
    ChatComplicationEntry(date: .now, chat: nil)
  }

  func snapshot(for configuration: ChatComplicationIntent, in context: Context) async
    -> ChatComplicationEntry
  {
    entry(for: configuration, in: context)
  }

  func timeline(for configuration: ChatComplicationIntent, in context: Context) async
    -> Timeline<ChatComplicationEntry>
  {
    // The watch app reloads complications when its list of bots changes.
    Timeline(entries: [entry(for: configuration, in: context)], policy: .never)
  }

  /// The watch face editor offers the app, then one complication per bot; picking one makes it the
  /// main bot.
  func recommendations() -> [AppIntentRecommendation<ChatComplicationIntent>] {
    [AppIntentRecommendation(intent: ChatComplicationIntent(), description: "Open App")]
      + WatchShelf.load().map { chat in
        AppIntentRecommendation(
          intent: ChatComplicationIntent(bot: ChatEntity(chat: chat)),
          description: chat.space.map { "\(chat.name) · \($0)" } ?? chat.name)
      }
  }

  /// The latest name and picture, and nothing once the bot is gone or the account signed out.
  private func entry(for configuration: ChatComplicationIntent, in context: Context) -> ChatComplicationEntry {
    let id = configuration.bot?.id
    guard let chat = WatchShelf.load().first(where: { $0.id == id }) else {
      return ChatComplicationEntry(date: .now, chat: nil)
    }
    let data = chat.picture.flatMap { WatchShelf.facePicture(chat.id, key: $0) }
    // Twice the points for the watch's Retina screen. A corner or a row shows the picture small,
    // whatever room the complication has, and refuses to draw a larger one.
    let side: CGFloat
    switch context.family {
    case .accessoryCorner: side = 64
    case .accessoryRectangular: side = 72
    default: side = max(min(context.displaySize.width, context.displaySize.height), 32) * 2
    }
    let image = data.flatMap { fitted($0, side: side) } ?? chat.avatar.flatMap { fitted($0, side: side) }
    return ChatComplicationEntry(date: .now, chat: chat, image: image)
  }

  private func fitted(_ data: Data, side: CGFloat) -> UIImage? {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
      let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceThumbnailMaxPixelSize: Int(side.rounded(.up)),
      ] as CFDictionary)
    else { return nil }
    return UIImage(cgImage: image)
  }
}

struct ChatComplicationView: View {
  let chat: WatchShelfChat?
  let image: UIImage?
  @Environment(\.widgetFamily) private var family

  var body: some View {
    content
      .widgetURL(chat.flatMap(WatchShelf.voiceURL(for:)))
      .accessibilityLabel(chat?.name ?? "Rakazo")
  }

  @ViewBuilder private var content: some View {
    switch family {
    case .accessoryInline:
      Label {
        Text(chat?.name ?? "Rakazo")
      } icon: {
        if chat == nil, let mark = UIImage(named: "RakazoMark") {
          Image(uiImage: mark.drawn(at: 20)).renderingMode(.template)
        } else {
          Image(systemName: "mic.fill")
        }
      }
    case .accessoryRectangular:
      HStack(spacing: 8) {
        ChatComplicationAvatar(chat: chat, image: image).frame(width: 36, height: 36)
        VStack(alignment: .leading, spacing: 2) {
          Text(chat?.name ?? "Rakazo").font(.headline).lineLimit(1).widgetAccentable()
          if chat != nil {
            Image(systemName: "mic.fill").font(.footnote).foregroundStyle(.secondary)
          }
        }
        Spacer(minLength: 0)
      }
    case .accessoryCorner:
      ChatComplicationAvatar(chat: chat, image: image)
        .widgetLabel { Text(chat?.name ?? "Rakazo") }
    default:
      ChatComplicationAvatar(chat: chat, image: image)
    }
  }
}

private struct ChatComplicationAvatar: View {
  let chat: WatchShelfChat?
  let image: UIImage?
  @Environment(\.widgetFamily) private var family
  @Environment(\.widgetRenderingMode) private var renderingMode

  /// Tinted faces draw a picture by its opacity, so an opaque one shows as a solid disc of the tint.
  /// Its brightness as opacity keeps the picture recognizable in the tint.
  @ViewBuilder private func picture(_ image: Image) -> some View {
    if renderingMode == .fullColor { image.scaledToFill() }
    else {
      image.scaledToFill().luminanceToAlpha()
        .background(AccessoryWidgetBackground())
    }
  }

  var body: some View {
    if let image {
      picture(Image(uiImage: image).resizable())
        .clipShape(Circle())
    } else if let chat {
      ZStack {
        if renderingMode == .fullColor, let color = chat.color.flatMap(Color.init(hex:)) {
          Circle().fill(color)
        } else {
          AccessoryWidgetBackground().clipShape(Circle())
        }
        Text(chat.name.prefix(1).uppercased())
          .font(.system(size: 20, weight: .semibold, design: .rounded))
          .minimumScaleFactor(0.5)
          .widgetAccentable()
      }
    } else if renderingMode == .fullColor, let icon = UIImage(named: "RakazoIcon") {
      Image(uiImage: fitted(icon)).resizable().scaledToFit().clipShape(Circle())
    } else if let mark = UIImage(named: "RakazoMark") {
      ZStack {
        AccessoryWidgetBackground()
        Image(uiImage: fitted(mark)).resizable().scaledToFit().widgetAccentable()
      }
      .clipShape(Circle())
    }
  }

  private func fitted(_ image: UIImage) -> UIImage {
    family == .accessoryCorner ? image.drawn(at: 30) : image
  }
}

private extension UIImage {
  /// The system leaves a complication empty when its picture has many more pixels than its place.
  func drawn(at side: CGFloat) -> UIImage {
    let size = CGSize(width: side, height: side)
    UIGraphicsBeginImageContextWithOptions(size, false, 0)
    defer { UIGraphicsEndImageContext() }
    draw(in: CGRect(origin: .zero, size: size))
    return UIGraphicsGetImageFromCurrentImageContext() ?? self
  }
}
