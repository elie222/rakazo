import AppIntents
import Foundation

/// The bots the app last saved for the widgets, written by lib/widgets/widget-snapshot.ts.
/// Compiled into the widget extension and the app, which runs the Talk to Bot control.
struct BotsSnapshot: Codable {
  enum State: String, Codable { case waiting, working, idle }

  /// Whether message text may show: never, only while the phone is unlocked, or always. It
  /// follows the app's Show Previews setting for notifications.
  enum Previews: String, Codable { case never, unlocked, always }

  struct Avatar: Codable {
    enum Kind: String, Codable { case art, image, plain }
    var kind: Kind
    /// The bot's colour, which tints the ring around the avatar.
    var color: String
    var fill: String?
    /// A key into the snapshot's `paths`.
    var body: String?
    var eyes: String?
    var eyeInk: String?
    /// A photo the app wrote beside the snapshot.
    var file: String?
  }

  struct Bot: Codable, Identifiable {
    var id: String
    var spaceId: String
    var name: String
    var state: State
    var unread: Bool?
    /// What the bot is doing, in the app's own words.
    var activity: String?
    /// The bot's own latest message as plain text.
    var preview: String?
    var updatedAt: Date
    var avatar: Avatar?

    /// Opens this bot's chat, the same link a notification opens.
    var link: URL? {
      var parts = URLComponents()
      parts.scheme = "rakazo"
      parts.host = "thread"
      parts.queryItems = [
        URLQueryItem(name: "botId", value: id), URLQueryItem(name: "spaceId", value: spaceId),
      ]
      return parts.url
    }
  }

  var apiBase: String
  var userId: String
  var updatedAt: Date
  var previews: Previews?
  /// Bots waiting on the user, including those past the list.
  var waiting: Int
  var paths: [String: String]?
  /// Waiting first, then working, each newest first.
  var bots: [Bot]
}

extension BotsSnapshot {
  private static let key = "rakazo.widget_snapshot"

  /// The app's group is "group.<bundle id>"; the extension's id is the app's plus ".widgets".
  static var appGroup: String? {
    guard let bundle = Bundle.main.bundleIdentifier,
      let app = bundle.components(separatedBy: ".widgets").first
    else { return nil }
    return "group.\(app)"
  }

  static var defaults: UserDefaults? { appGroup.flatMap { UserDefaults(suiteName: $0) } }

  /// Where the app writes the photos the snapshot names.
  static var imagesDirectory: URL? {
    appGroup.flatMap { FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: $0) }?
      .appendingPathComponent("widget-avatars", isDirectory: true)
  }

  /// Nil when the user is signed out or has not opened the app since the widget was added.
  static func load() -> BotsSnapshot? {
    guard let json = defaults?.string(forKey: key), let data = json.data(using: .utf8) else {
      return nil
    }
    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .custom { decoder in
      let text = try decoder.singleValueContainer().decode(String.self)
      let formatter = ISO8601DateFormatter()
      formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
      guard let date = formatter.date(from: text) ?? ISO8601DateFormatter().date(from: text) else {
        throw DecodingError.dataCorrupted(
          .init(codingPath: decoder.codingPath, debugDescription: "Not a date: \(text)"))
      }
      return date
    }
    return try? decoder.decode(BotsSnapshot.self, from: data)
  }

  /// The chosen bots that still exist, in the order chosen; with none chosen, the first `count`
  /// in the snapshot's own order (needs you first, then working, then newest).
  func bots(_ chosen: [WidgetBotEntity]?, count: Int) -> [Bot] {
    guard let chosen, !chosen.isEmpty else { return Array(bots.prefix(count)) }
    return Array(chosen.compactMap { entity in bots.first { $0.id == entity.botId } }.prefix(count))
  }
}

/// A bot as the widgets and the Talk to Bot control offer it, from the bots the app last saved:
/// the widget extension cannot reach the app's session or the network.
struct WidgetBotEntity: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Bot"
  static let defaultQuery = WidgetBotQuery()

  var id: String { "\(spaceId)/\(botId)" }
  let botId: String
  let spaceId: String
  let name: String

  var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)") }

  init(botId: String, spaceId: String, name: String) {
    self.botId = botId
    self.spaceId = spaceId
    self.name = name
  }

  init(_ bot: BotsSnapshot.Bot) {
    self.init(botId: bot.id, spaceId: bot.spaceId, name: bot.name)
  }
}

struct WidgetBotQuery: EntityQuery {
  func entities(for identifiers: [String]) async throws -> [WidgetBotEntity] {
    let bots = BotsSnapshot.load()?.bots ?? []
    return identifiers.compactMap { id in
      bots.first { "\($0.spaceId)/\($0.id)" == id }.map(WidgetBotEntity.init)
    }
  }

  func suggestedEntities() async throws -> [WidgetBotEntity] {
    (BotsSnapshot.load()?.bots ?? []).map(WidgetBotEntity.init)
  }
}
