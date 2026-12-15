import AppIntents
import SwiftUI
import WidgetKit

struct HomeBots: Widget {
  var body: some WidgetConfiguration {
    AppIntentConfiguration(kind: "HomeBots", intent: HomeBotsIntent.self, provider: HomeBotsProvider()) {
      HomeBotsView(bots: $0.bots, previews: $0.previews)
        .containerBackground(.background, for: .widget)
    }
    .configurationDisplayName("Bots")
    .description("See your pinned and recent chats, or choose specific bots.")
    .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
  }
}

struct HomeBotsIntent: WidgetConfigurationIntent {
  static let title: LocalizedStringResource = "Bots"

  @Parameter(title: "Bots") var bots: [HomeBotChoice]?
  @Parameter(title: "Show message previews", default: false) var previews: Bool
}

// Keep message text out of the configuration saved by iOS.
struct HomeBotChoice: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Bot"
  static let defaultQuery = HomeBotQuery()
  let id: String
  let name: String
  var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)") }
}

struct HomeBotQuery: EntityQuery {
  func entities(for identifiers: [String]) async throws -> [HomeBotChoice] {
    HomeBot.load(ids: identifiers).map { HomeBotChoice(id: $0.id, name: $0.name) }
  }

  func suggestedEntities() async throws -> [HomeBotChoice] {
    HomeBot.load().map { HomeBotChoice(id: $0.id, name: $0.name) }
  }
}

struct HomeBot: Decodable, Identifiable {
  let id: String
  let spaceId: String
  let name: String
  let color: String?
  let unread: Bool
  let working: Bool
  let waiting: Bool
  let preview: String

  var link: URL? { chatLink(spaceId: spaceId, botId: id) }

  static func load(ids: [String]? = nil) -> [HomeBot] {
    guard let bundle = Bundle.main.bundleIdentifier,
      let defaults = UserDefaults(suiteName: "group.\(bundle.dropLast(".widgets".count))"),
      let json = defaults.string(forKey: "homeBots"),
      let bots = try? JSONDecoder().decode([HomeBot].self, from: Data(json.utf8))
    else { return [] }
    guard let ids else { return bots }
    return ids.compactMap { id in bots.first { $0.id == id } }
  }

  static let examples = [
    HomeBot(id: "1", spaceId: "", name: "Planner", color: "#E99350", unread: true,
            working: false, waiting: true, preview: "Move lunch to Thursday?"),
    HomeBot(id: "2", spaceId: "", name: "Research", color: "#57BDA4", unread: false,
            working: true, waiting: false, preview: "Comparing the two routes"),
    HomeBot(id: "3", spaceId: "", name: "Inbox", color: "#729BEE", unread: true,
            working: false, waiting: false, preview: "The weekly brief is ready"),
    HomeBot(id: "4", spaceId: "", name: "Trip planner", color: "#CB86EC", unread: false,
            working: false, waiting: false, preview: "Hotel confirmed"),
    HomeBot(id: "5", spaceId: "", name: "Book club", color: "#EAC35A", unread: true,
            working: false, waiting: false, preview: "Three new suggestions"),
    HomeBot(id: "6", spaceId: "", name: "Recipes", color: "#E48686", unread: false,
            working: false, waiting: false, preview: "Shopping list updated"),
  ]
}

struct HomeBotsEntry: TimelineEntry {
  let date = Date()
  let bots: [HomeBot]
  let previews: Bool
}

struct HomeBotsProvider: AppIntentTimelineProvider {
  func placeholder(in context: Context) -> HomeBotsEntry {
    HomeBotsEntry(bots: HomeBot.examples, previews: true)
  }

  func snapshot(for configuration: HomeBotsIntent, in context: Context) async -> HomeBotsEntry {
    context.isPreview ? placeholder(in: context) : entry(configuration)
  }

  func timeline(for configuration: HomeBotsIntent, in context: Context) async -> Timeline<HomeBotsEntry> {
    Timeline(entries: [entry(configuration)], policy: .never)
  }

  private func entry(_ configuration: HomeBotsIntent) -> HomeBotsEntry {
    let ids = configuration.bots?.map(\.id) ?? []
    return HomeBotsEntry(bots: HomeBot.load(ids: ids.isEmpty ? nil : ids), previews: configuration.previews)
  }
}

struct HomeBotsView: View {
  @Environment(\.widgetFamily) private var family
  let bots: [HomeBot]
  let previews: Bool

  var body: some View {
    if let first = bots.first {
      if family == .systemSmall {
        VStack(alignment: .leading, spacing: 4) {
          avatar(first, size: 54)
          Spacer(minLength: 2)
          Text(first.name).font(.headline).lineLimit(1)
          detail(first).lineLimit(2)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .widgetURL(first.link)
        .privacySensitive()
      } else {
        VStack(spacing: 8) {
          if family == .systemLarge {
            HStack {
              Text("Bots").font(.headline)
              Spacer()
              Text("\(bots.filter(\.unread).count) unread").foregroundStyle(.secondary)
            }
          }
          row(bots.prefix(3))
          if family == .systemLarge && bots.count > 3 {
            row(bots.dropFirst(3).prefix(3))
          }
        }
        .privacySensitive()
      }
    } else {
      VStack(spacing: 8) {
        appMark(size: 36)
        Text("Open Rakazo to see your bots").font(.subheadline).multilineTextAlignment(.center)
      }
    }
  }

  private func row(_ bots: ArraySlice<HomeBot>) -> some View {
    HStack(spacing: 6) {
      ForEach(bots) { bot in
        if let link = bot.link {
          Link(destination: link) {
            VStack(spacing: 4) {
              detail(bot)
                .lineLimit(2, reservesSpace: true)
                .multilineTextAlignment(.center)
                .minimumScaleFactor(0.85)
              avatar(bot, size: 48)
              Text(bot.name)
                .font(.subheadline.weight(.semibold))
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(Rectangle())
          }
        }
      }
    }
  }

  private func detail(_ bot: HomeBot) -> some View {
    Group {
      if previews && !bot.preview.isEmpty { Text(bot.preview) }
      else if bot.waiting { Text("Needs attention") }
      else if bot.working { Text("Working…") }
      else if bot.unread { Text("Unread") }
      else { Text("Open chat") }
    }
    .font(.footnote)
    .foregroundStyle(.secondary)
  }

  private func avatar(_ bot: HomeBot, size: CGFloat) -> some View {
    let rgb = UInt32((bot.color ?? "").dropFirst(), radix: 16)
    let color = rgb.map {
      Color(red: Double($0 >> 16) / 255, green: Double(($0 >> 8) & 255) / 255, blue: Double($0 & 255) / 255)
    } ?? .secondary
    return ZStack {
      if rgb != nil {
        Circle().fill(color.opacity(0.18))
        Capsule().fill(color).frame(width: size * 0.86, height: size * 1.20)
          .offset(y: size * 0.23)
        HStack(spacing: size * 0.09) {
          ForEach(0..<2) { _ in
            Ellipse().fill(.black.opacity(0.82)).frame(width: size * 0.104, height: size * 0.16)
          }
        }
      } else {
        Circle().fill(.secondary.opacity(0.2))
        Text(bot.name.prefix(1)).font(.headline)
      }
    }
      .frame(width: size, height: size)
      .clipShape(Circle())
      .accessibilityHidden(true)
      .overlay(alignment: .bottomTrailing) {
        if bot.waiting || bot.unread || bot.working {
          Image(systemName: bot.waiting ? "exclamationmark.circle.fill" : bot.working ? "ellipsis.circle.fill" : "circle.fill")
            .font(.system(size: bot.waiting || bot.working ? 14 : 9))
            .foregroundStyle(bot.waiting ? Color.orange : Color.blue)
            .background(.background, in: Circle())
        }
      }
  }
}
