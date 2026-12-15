import AppIntents
import SwiftUI
import WidgetKit

struct HomeBots: Widget {
  var body: some WidgetConfiguration {
    AppIntentConfiguration(kind: "HomeBots", intent: HomeBotsIntent.self, provider: HomeBotsProvider()) {
      HomeBotsView(bots: $0.bots, unread: $0.unread, date: $0.date, missingPicks: $0.missingPicks)
        .containerBackground(.background, for: .widget)
    }
    .configurationDisplayName("Bots")
    .description("See pinned and recent chats or choose bots from your current inbox.")
    .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
  }
}

struct HomeBotsIntent: WidgetConfigurationIntent {
  static let title: LocalizedStringResource = "Bots"

  @Parameter(title: "Bots", size: [
    .systemSmall: .init(min: 0, max: 1),
    .systemMedium: .init(min: 0, max: 3),
    .systemLarge: .init(min: 0, max: 6),
  ])
  var bots: [HomeBotChoice]?
}

struct HomeBotChoice: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Bot"
  static let defaultQuery = HomeBotQuery()
  let id: String
  let name: String
  let spaceName: String?

  init(_ bot: HomeBot) {
    id = bot.id
    name = bot.name
    spaceName = bot.spaceName
  }

  init(unavailableID: String) {
    id = unavailableID
    name = "Unavailable bot"
    spaceName = nil
  }

  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(title: "\(name)", subtitle: spaceName.map { "\($0)" })
  }
}

struct HomeBotQuery: EntityQuery {
  func entities(for identifiers: [String]) async throws -> [HomeBotChoice] {
    let bots = HomeBot.load() ?? []
    return identifiers.map { id in
      bots.first { $0.id == id }.map(HomeBotChoice.init) ?? HomeBotChoice(unavailableID: id)
    }
  }

  func suggestedEntities() async throws -> [HomeBotChoice] {
    (HomeBot.load() ?? []).map(HomeBotChoice.init)
  }
}

struct HomeBot: Decodable, Identifiable {
  let id: String
  let spaceId: String
  var spaceName: String?
  let name: String
  let color: String?
  let unread: Bool
  let working: Bool
  let waiting: Bool
  var snoozedUntilMs: Double?

  var wake: Date? { snoozedUntilMs.map { Date(timeIntervalSince1970: $0 / 1000) } }

  // Core supplies the wake time. WidgetKit can render after it passes while the app is closed.
  func snoozed(at date: Date) -> Bool { (wake ?? .distantPast) > date }

  var link: URL? {
    chatLink(spaceId: spaceId, botId: id)?.appending(queryItems: [URLQueryItem(name: "widget", value: "1")])
  }

  static func load() -> [HomeBot]? {
    guard let bundle = Bundle.main.bundleIdentifier,
      let defaults = UserDefaults(suiteName: "group.\(bundle.dropLast(".widgets".count))"),
      let json = defaults.string(forKey: "homeBots"),
      let bots = try? JSONDecoder().decode([HomeBot].self, from: Data(json.utf8))
    else { return nil }
    return bots
  }

  static let examples = [
    HomeBot(id: "1", spaceId: "", name: "Planner", color: "#E99350", unread: true,
            working: false, waiting: true),
    HomeBot(id: "2", spaceId: "", name: "Research", color: "#57BDA4", unread: false,
            working: true, waiting: false),
    HomeBot(id: "3", spaceId: "", name: "Inbox", color: "#729BEE", unread: true,
            working: false, waiting: false),
    HomeBot(id: "4", spaceId: "", name: "Trip planner", color: "#CB86EC", unread: false,
            working: false, waiting: false),
    HomeBot(id: "5", spaceId: "", name: "Book club", color: "#EAC35A", unread: true,
            working: false, waiting: false),
    HomeBot(id: "6", spaceId: "", name: "Recipes", color: "#E48686", unread: false,
            working: false, waiting: false),
  ]
}

struct HomeBotsEntry: TimelineEntry {
  let date: Date
  let bots: [HomeBot?]
  let unread: Int
  let missingPicks: Bool

  init(bots: [HomeBot?], automatic: Bool = true, date: Date = .now) {
    self.date = date
    let available = bots.compactMap { $0 }
    missingPicks = !automatic && available.isEmpty
    let awake = available.filter { !$0.snoozed(at: date) }
    self.bots = automatic ? Array(awake.prefix(6)) : bots
    unread = awake.filter(\.unread).count
  }

  static func timeline(bots: [HomeBot?], automatic: Bool, now: Date = .now) -> Timeline<HomeBotsEntry> {
    let wakes = Set(bots.compactMap { $0?.wake }.filter { $0 > now }).sorted()
    // Bound the work for large inboxes while covering multiple wakes without a provider reload.
    let scheduled = wakes.prefix(32)
    let entries = ([now] + scheduled).map { HomeBotsEntry(bots: bots, automatic: automatic, date: $0) }
    return Timeline(entries: entries, policy: scheduled.count < wakes.count ? .atEnd : .never)
  }
}

struct HomeBotsProvider: AppIntentTimelineProvider {
  func placeholder(in context: Context) -> HomeBotsEntry {
    HomeBotsEntry(bots: HomeBot.examples)
  }

  func snapshot(for configuration: HomeBotsIntent, in context: Context) async -> HomeBotsEntry {
    if context.isPreview { return placeholder(in: context) }
    let selection = selection(configuration, family: context.family)
    return HomeBotsEntry(bots: selection.bots, automatic: selection.automatic)
  }

  func timeline(for configuration: HomeBotsIntent, in context: Context) async -> Timeline<HomeBotsEntry> {
    let selection = selection(configuration, family: context.family)
    return HomeBotsEntry.timeline(bots: selection.bots, automatic: selection.automatic)
  }

  private func selection(_ configuration: HomeBotsIntent, family: WidgetFamily) -> (bots: [HomeBot?], automatic: Bool) {
    // Resizing can leave a longer selection saved by the previous family.
    let limit = family == .systemSmall ? 1 : family == .systemMedium ? 3 : 6
    let ids = configuration.bots?.prefix(limit).map(\.id) ?? []
    guard let bots = HomeBot.load() else { return ([], true) }
    if ids.isEmpty { return (bots, true) }
    // Preserve the configured position even when a chat is no longer available.
    return (ids.map { id in bots.first { $0.id == id } }, false)
  }
}

struct HomeBotsView: View {
  @Environment(\.widgetFamily) private var family
  let bots: [HomeBot?]
  let unread: Int
  let date: Date
  let missingPicks: Bool

  var body: some View {
    if let first = bots.compactMap({ $0 }).first {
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
              Text("\(unread) unread").foregroundStyle(.secondary)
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
        Group {
          if missingPicks { Text("Edit the widget to choose another bot") }
          else { Text("Open Rakazo to see your bots") }
        }
        .font(.subheadline)
        .multilineTextAlignment(.center)
      }
    }
  }

  private func row(_ bots: ArraySlice<HomeBot?>) -> some View {
    HStack(spacing: 6) {
      ForEach(bots.indices, id: \.self) { index in
        if let bot = bots[index], let link = bot.link {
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
        } else {
          VStack(spacing: 6) {
            Image(systemName: "person.crop.circle.badge.questionmark").font(.title)
            Text("Unavailable bot").font(.footnote).multilineTextAlignment(.center)
          }
          .foregroundStyle(.secondary)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .accessibilityHint("Edit the widget to choose another bot")
        }
      }
    }
  }

  private func detail(_ bot: HomeBot) -> some View {
    Group {
      if bot.snoozed(at: date) { Text("Snoozed") }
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
        if !bot.snoozed(at: date) && (bot.waiting || bot.unread || bot.working) {
          Image(systemName: bot.waiting ? "exclamationmark.circle.fill" : bot.working ? "ellipsis.circle.fill" : "circle.fill")
            .font(.system(size: bot.waiting || bot.working ? 14 : 9))
            .foregroundStyle(bot.waiting ? Color.orange : Color.blue)
            .background(.background, in: Circle())
        }
      }
  }
}
