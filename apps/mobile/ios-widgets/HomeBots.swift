import AppIntents
import SwiftUI
import UIKit
import WidgetKit

struct HomeBots: Widget {
  var body: some WidgetConfiguration {
    AppIntentConfiguration(kind: "HomeBots", intent: HomeBotsIntent.self, provider: HomeBotsProvider()) {
      HomeBotsView(bots: $0.bots, unread: $0.unread, date: $0.date, missingPicks: $0.missingPicks)
        .containerBackground(.background, for: .widget)
    }
    .configurationDisplayName("Bots")
    .description("See pinned and recent chats or choose bots from your current inbox.")
    .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryRectangular])
  }
}

struct HomeBotsIntent: WidgetConfigurationIntent {
  static let title: LocalizedStringResource = "Bots"

  @Parameter(title: "Bots", size: [
    .accessoryRectangular: .init(min: 0, max: 1),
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
  var avatarKey: String? = nil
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

  private static var appGroup: String? {
    guard let bundle = Bundle.main.bundleIdentifier, bundle.hasSuffix(".widgets") else { return nil }
    return "group.\(bundle.dropLast(".widgets".count))"
  }

  static func load() -> [HomeBot]? {
    guard let group = appGroup,
      let defaults = UserDefaults(suiteName: group),
      let json = defaults.string(forKey: "homeBots"),
      let bots = try? JSONDecoder().decode([HomeBot].self, from: Data(json.utf8))
    else { return nil }
    return bots
  }

  static func avatarImage(id: String, key: String?) -> UIImage? {
    guard let key, !id.isEmpty, !key.isEmpty,
      (id + key).allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }),
      let group = appGroup,
      let folder = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)?
        .appendingPathComponent("home-bot-avatars", isDirectory: true)
    else { return nil }
    return UIImage(contentsOfFile: folder.appendingPathComponent("\(id)-\(key).png").path)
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
    let limit = family == .systemLarge ? 6 : family == .systemMedium ? 3 : 1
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
      if family == .accessoryRectangular {
        VStack(alignment: .leading, spacing: 2) {
          Text(first.name).font(.headline).lineLimit(1)
          detail(first)
        }
        .widgetURL(first.link)
        .privacySensitive()
      } else if family == .systemSmall {
        VStack(alignment: .leading, spacing: 3) {
          avatar(first, size: 54)
          Spacer(minLength: 2)
          Text(first.name).font(.headline).lineLimit(1)
          detail(first)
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
        if family != .accessoryRectangular { appMark(size: 36) }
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
    let avatarSize: CGFloat = family == .systemLarge ? 48 : 54
    return HStack(spacing: 8) {
      ForEach(bots.indices, id: \.self) { index in
        if let bot = bots[index], let link = bot.link {
          Link(destination: link) {
            VStack(spacing: 3) {
              avatar(bot, size: avatarSize)
                .padding(.bottom, 3)
              Text(bot.name)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.primary)
                .lineLimit(1)
                .minimumScaleFactor(0.85)
              detail(bot)
                .minimumScaleFactor(0.8)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(Rectangle())
          }
          .tint(.primary)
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
      else if bot.waiting { Text("Needs you") }
      else if bot.working { Text("Working…") }
      else if bot.unread { Text("Unread") }
      else { Text("Open chat") }
    }
    .font(.caption)
    .foregroundStyle(.secondary)
    .lineLimit(1)
  }

  private func avatar(_ bot: HomeBot, size: CGFloat) -> some View {
    let image = HomeBot.avatarImage(id: bot.id, key: bot.avatarKey)
    let rgb = UInt32((bot.color ?? "").dropFirst(), radix: 16)
    let color = rgb.map {
      Color(red: Double($0 >> 16) / 255, green: Double(($0 >> 8) & 255) / 255, blue: Double($0 & 255) / 255)
    } ?? .secondary
    return ZStack {
      if let image {
        if rgb != nil {
          Circle().fill(color.opacity(0.14))
        }
        Image(uiImage: image)
          .resizable()
          .scaledToFill()
      } else if rgb != nil {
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
      .overlay(alignment: .bottomTrailing) {
        statusBadge(bot)
      }
      .accessibilityHidden(true)
  }

  @ViewBuilder
  private func statusBadge(_ bot: HomeBot) -> some View {
    if !bot.snoozed(at: date) && (bot.waiting || bot.working || bot.unread) {
      Group {
        if bot.waiting {
          Image(systemName: "message.circle.fill")
            .symbolRenderingMode(.palette)
            .foregroundStyle(.white, Color.blue)
            .font(.system(size: 16))
        } else if bot.working {
          Image(systemName: "ellipsis.circle.fill")
            .symbolRenderingMode(.palette)
            .foregroundStyle(.white, Color.blue)
            .font(.system(size: 16))
        } else {
          Circle()
            .fill(Color.blue)
            .frame(width: 10, height: 10)
            .padding(2)
        }
      }
      .padding(1.5)
      .background(.background, in: Circle())
    }
  }
}
