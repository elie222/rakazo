import AppIntents
import Foundation
import ImageIO
import SwiftUI

/// A bot the watch face can offer, as the watch app last listed it.
struct WatchShelfChat: Codable, Hashable, Identifiable {
  let kind: String
  let id: String
  let name: String
  var color: String?
  var avatar: Data?
  /// The bot's Space, named when the account has several.
  var space: String?
  var spaceId: String?
  /// Names the bot's picture; a sharp copy for the face is saved under it.
  var picture: String?
}

/// The bots the watch app saves for its complications, in the App Group both can read.
enum WatchShelf {
  static let complicationKind = "WatchChatComplication"
  static let talkControlKind = "TalkToBotControl"

  private static var container: URL? {
    // The watch app is <app>.watchkitapp and its complications <app>.watchkitapp.complications.
    guard let bundle = Bundle.main.bundleIdentifier,
      let app = bundle.components(separatedBy: ".watchkitapp").first
    else { return nil }
    return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.\(app)")
  }

  private static var file: URL? { container?.appending(path: "watch-chats.json") }
  private static var pictureFolder: URL? { container?.appending(path: "face-pictures") }

  private static func pictureFile(_ id: String, key: String) -> URL? {
    // Ids and keys are letters, digits and dashes; anything else never names a file.
    guard !id.isEmpty, (id + key).allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") })
    else { return nil }
    return pictureFolder?.appending(path: "\(id)-\(key).jpg")
  }

  static func facePicture(_ id: String, key: String) -> Data? {
    guard let file = pictureFile(id, key: key), let data = try? Data(contentsOf: file),
      let source = CGImageSourceCreateWithData(data as CFData, nil),
      CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete
    else { return nil }
    return data
  }

  /// Keep exactly the versions referenced by the saved shelf, even for IDs sharing a prefix.
  static func keepFacePictures(of chats: [WatchShelfChat]) {
    guard let folder = pictureFolder else { return }
    let files = Set(chats.compactMap { chat in
      chat.picture.flatMap { pictureFile(chat.id, key: $0)?.lastPathComponent }
    })
    let manager = FileManager.default
    for name in (try? manager.contentsOfDirectory(atPath: folder.path())) ?? []
    where !files.contains(name) {
      try? manager.removeItem(at: folder.appending(path: name))
    }
  }

  /// Saves a bot's sharp picture.
  static func saveFacePicture(_ data: Data, id: String, key: String) -> Bool {
    guard let folder = pictureFolder, let file = pictureFile(id, key: key) else { return false }
    let manager = FileManager.default
    try? manager.createDirectory(at: folder, withIntermediateDirectories: true)
    return (try? data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])) != nil
  }

  static func load() -> [WatchShelfChat] {
    guard let file, let data = try? Data(contentsOf: file) else { return [] }
    return (try? JSONDecoder().decode([WatchShelfChat].self, from: data)) ?? []
  }

  static func save(_ chats: [WatchShelfChat]) -> Bool {
    guard let file, let data = try? JSONEncoder().encode(chats) else { return false }
    do {
      try data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
      keepFacePictures(of: chats)
      return true
    } catch {
      return false
    }
  }

  /// Opens the chat and starts listening.
  static func voiceURL(for chat: WatchShelfChat) -> URL? {
    var components = URLComponents()
    components.scheme = "rakazo-watch"
    components.host = "voice"
    components.queryItems = [.init(name: "kind", value: chat.kind), .init(name: "id", value: chat.id)]
    return components.url
  }

  static func voiceTarget(_ url: URL) -> (kind: String, id: String)? {
    guard url.scheme == "rakazo-watch", url.host == "voice",
      let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
      let kind = items.first(where: { $0.name == "kind" })?.value,
      let id = items.first(where: { $0.name == "id" })?.value
    else { return nil }
    return (kind, id)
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

extension Color {
  /// A bot's color as the relay sends it, #RRGGBB.
  init?(hex: String) {
    guard hex.count == 7, let value = UInt32(hex.dropFirst(), radix: 16) else { return nil }
    self.init(
      red: Double((value >> 16) & 0xFF) / 255, green: Double((value >> 8) & 0xFF) / 255,
      blue: Double(value & 0xFF) / 255)
  }
}
