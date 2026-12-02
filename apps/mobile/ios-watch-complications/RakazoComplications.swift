import AppIntents
import ImageIO
import SwiftUI
import WidgetKit

/// A watch face complication for one bot: a tap opens its chat and starts listening.
@main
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

struct ChatEntity: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Bot"
  static let defaultQuery = ChatEntityQuery()
  let chat: WatchShelfChat

  var id: String { chat.id }
  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(title: "\(chat.name)", subtitle: chat.space.map { "\($0)" })
  }
}

struct ChatEntityQuery: EntityQuery {
  func entities(for identifiers: [String]) async throws -> [ChatEntity] {
    WatchShelf.load().filter { identifiers.contains($0.id) }.map(ChatEntity.init)
  }

  func suggestedEntities() async throws -> [ChatEntity] {
    WatchShelf.load().map(ChatEntity.init)
  }
}

struct ChatComplicationIntent: WidgetConfigurationIntent {
  static let title: LocalizedStringResource = "Bot"

  @Parameter(title: "Bot") var bot: ChatEntity?

  init() {}
  init(bot: ChatEntity) { self.bot = bot }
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

  /// The watch face editor offers one complication per bot; picking one makes it the main bot.
  func recommendations() -> [AppIntentRecommendation<ChatComplicationIntent>] {
    WatchShelf.load().map { chat in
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
    let data = chat.picture.flatMap { WatchShelf.facePicture(chat.id, key: $0) } ?? chat.avatar
    // Twice the points for the watch's Retina screen. A corner or a row shows the picture small,
    // whatever room the complication has, and refuses to draw a larger one.
    let side: CGFloat
    switch context.family {
    case .accessoryCorner: side = 64
    case .accessoryRectangular: side = 72
    default: side = max(min(context.displaySize.width, context.displaySize.height), 32) * 2
    }
    return ChatComplicationEntry(date: .now, chat: chat, image: data.flatMap { fitted($0, side: side) })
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
      Label(chat?.name ?? "Rakazo", systemImage: "mic.fill")
    case .accessoryRectangular:
      HStack(spacing: 8) {
        ChatComplicationAvatar(chat: chat, image: image).frame(width: 36, height: 36)
        VStack(alignment: .leading, spacing: 2) {
          Text(chat?.name ?? "Rakazo").font(.headline).lineLimit(1).widgetAccentable()
          Image(systemName: "mic.fill").font(.footnote).foregroundStyle(.secondary)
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
  @Environment(\.widgetRenderingMode) private var renderingMode

  /// Tinted faces draw a picture by its opacity, so an opaque one shows as a solid disc of the tint.
  /// Its brightness as opacity keeps the picture recognizable in the tint.
  @ViewBuilder private func picture(_ image: Image) -> some View {
    if renderingMode == .fullColor { image.scaledToFill() }
    else { image.scaledToFill().luminanceToAlpha() }
  }

  var body: some View {
    if let image {
      picture(Image(uiImage: image).resizable())
        .clipShape(Circle())
    } else {
      ZStack {
        if renderingMode == .fullColor, let color = chat?.color.flatMap(Color.init(hex:)) {
          Circle().fill(color)
        } else {
          AccessoryWidgetBackground().clipShape(Circle())
        }
        if let chat {
          Text(chat.name.prefix(1).uppercased())
            .font(.system(size: 20, weight: .semibold, design: .rounded))
            .minimumScaleFactor(0.5)
            .widgetAccentable()
        } else {
          Image(systemName: "mic.fill").font(.system(size: 18, weight: .semibold)).widgetAccentable()
        }
      }
    }
  }
}

