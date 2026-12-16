import CryptoKit
import Foundation
import ImageIO
import UIKit
import WidgetKit

/// Stores the widget's bot list in the App Group and caches resized photo avatars on disk so
/// UserDefaults stays small and WidgetKit stays within its image memory budget.
@available(iOS 18.0, *)
final class HomeBotsStore {
  static let shared = HomeBotsStore()
  private static let avatarPixels = 162
  private let queue = DispatchQueue(label: "com.rakazo.home-bots", qos: .utility)

  private struct IncomingBot: Decodable {
    let id: String
    let spaceId: String
    let spaceName: String?
    let name: String
    let color: String?
    let avatar: String?
    let unread: Bool
    let working: Bool
    let waiting: Bool
    let snoozedUntilMs: Double?
  }

  private struct StoredBot: Encodable {
    let id: String
    let spaceId: String
    let spaceName: String?
    let name: String
    let color: String?
    let avatarKey: String?
    let unread: Bool
    let working: Bool
    let waiting: Bool
    let snoozedUntilMs: Double?
  }

  func save(_ json: String?) {
    queue.async {
      self.persist(json)
    }
  }

  private func persist(_ json: String?) {
    guard let bundle = Bundle.main.bundleIdentifier else { return }
    let group = "group.\(bundle)"
    guard let defaults = UserDefaults(suiteName: group) else { return }
    let folder = FileManager.default
      .containerURL(forSecurityApplicationGroupIdentifier: group)?
      .appendingPathComponent("home-bot-avatars", isDirectory: true)

    guard let json else {
      if let folder { try? FileManager.default.removeItem(at: folder) }
      if defaults.string(forKey: "homeBots") != nil {
        defaults.removeObject(forKey: "homeBots")
        WidgetCenter.shared.reloadTimelines(ofKind: "HomeBots")
      }
      return
    }

    guard let incoming = try? JSONDecoder().decode([IncomingBot].self, from: Data(json.utf8)) else {
      return
    }

    var keptFiles = Set<String>()
    var stored: [StoredBot] = []
    stored.reserveCapacity(incoming.count)

    for bot in incoming {
      var avatarKey: String?
      if let folder, let dataUri = bot.avatar, Self.safeToken(bot.id) {
        let key = Self.hashKey(dataUri)
        let fileName = "\(bot.id)-\(key).png"
        let fileUrl = folder.appendingPathComponent(fileName)
        if FileManager.default.fileExists(atPath: fileUrl.path)
          || Self.writeThumbnail(dataUri, to: fileUrl, in: folder)
        {
          keptFiles.insert(fileName)
          avatarKey = key
        }
      }
      stored.append(StoredBot(
        id: bot.id,
        spaceId: bot.spaceId,
        spaceName: bot.spaceName,
        name: bot.name,
        color: bot.color,
        avatarKey: avatarKey,
        unread: bot.unread,
        working: bot.working,
        waiting: bot.waiting,
        snoozedUntilMs: bot.snoozedUntilMs
      ))
    }

    if let folder { Self.prune(folder, keeping: keptFiles) }

    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    guard let data = try? encoder.encode(stored), let encoded = String(data: data, encoding: .utf8),
      defaults.string(forKey: "homeBots") != encoded
    else { return }

    defaults.set(encoded, forKey: "homeBots")
    WidgetCenter.shared.reloadTimelines(ofKind: "HomeBots")
  }

  private static func safeToken(_ value: String) -> Bool {
    !value.isEmpty && value.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }
  }

  private static func hashKey(_ value: String) -> String {
    SHA256.hash(data: Data(value.utf8))
      .prefix(8)
      .map { String(format: "%02x", $0) }
      .joined()
  }

  private static func writeThumbnail(_ dataUri: String, to fileUrl: URL, in folder: URL) -> Bool {
    guard dataUri.hasPrefix("data:image/"), let comma = dataUri.firstIndex(of: ","),
      let raw = Data(base64Encoded: String(dataUri[dataUri.index(after: comma)...])),
      let source = CGImageSourceCreateWithData(raw as CFData, nil)
    else { return false }

    var limit = avatarPixels
    if let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let width = props[kCGImagePropertyPixelWidth] as? Int,
      let height = props[kCGImagePropertyPixelHeight] as? Int, min(width, height) > 0
    {
      let ratio = Double(max(width, height)) / Double(min(width, height))
      limit = Int(ceil(Double(avatarPixels) * min(ratio, 8)))
    }

    guard let thumb = CGImageSourceCreateThumbnailAtIndex(source, 0, [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: limit,
    ] as CFDictionary) else { return false }

    let side = min(avatarPixels, thumb.width, thumb.height)
    let cropped = thumb.cropping(to: CGRect(
      x: (thumb.width - side) / 2,
      y: (thumb.height - side) / 2,
      width: side,
      height: side
    )) ?? thumb

    guard let png = UIImage(cgImage: cropped).pngData() else { return false }
    do {
      try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
      try png.write(to: fileUrl, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
      return true
    } catch {
      return false
    }
  }

  private static func prune(_ folder: URL, keeping kept: Set<String>) {
    let manager = FileManager.default
    guard let names = try? manager.contentsOfDirectory(atPath: folder.path) else { return }
    for name in names where !kept.contains(name) {
      try? manager.removeItem(at: folder.appendingPathComponent(name))
    }
  }
}
