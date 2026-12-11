import ExpoModulesCore
import Foundation
import ImageIO
import UIKit
import UniformTypeIdentifiers
import WidgetKit

/// The bots the Home Screen and Lock Screen widgets draw, in the App Group the widget extension
/// reads (ios-widgets/BotsSnapshot.swift). The JSON is built in lib/widgets/widget-snapshot.ts.
enum WidgetSnapshotStore {
  private static let key = "rakazo.widget_snapshot"
  /// When a push last marked a bot, so an inbox read from before it never undoes the mark.
  private static let patchedAtKey = "rakazo.widget_snapshot_patched_at"
  /// When each widget or the Talk to Bot control last drew the bot it was set to, one key per bot
  /// (BotsSnapshot.swift).
  private static let choicePrefix = "rakazo.widget_choice."
  /// The widgets draw a photo at most 72 points across, at most 120 pixels here.
  private static let maxImagePixels = 120
  private static let queue = DispatchQueue(label: "com.rakazo.widget-snapshot")

  /// Written into Info.plist by plugins/with-app-intents.js, which owns the name.
  private static var group: String? {
    Bundle.main.object(forInfoDictionaryKey: "RakazoAppGroup") as? String
  }
  private static var defaults: UserDefaults? { group.flatMap { UserDefaults(suiteName: $0) } }
  private static var imagesDirectory: URL? {
    group.flatMap { FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: $0) }?
      .appendingPathComponent("widget-avatars", isDirectory: true)
  }

  /// Saves the snapshot, or clears it and every photo on sign-out. `images` holds the photos
  /// the app has not handed over since it started, by file name, as data URLs; a photo no bot
  /// names any more is deleted. A clear is done before the call returns: the app clears on an
  /// account switch before saving the new session, so a quit right after never keeps the last
  /// account's bots.
  static func write(_ json: String?, images: [String: String], startedAt: Double = 0) {
    let work: () -> Void = {
      if let json {
        // Re-check freshness on the queue so a push that landed after JS checked never gets overwritten.
        if startedAt > 0, let patchedAt = defaults?.double(forKey: patchedAtKey),
          startedAt < patchedAt
        {
          return
        }
        writeImages(images, keeping: fileNames(in: json))
        defaults?.set(json, forKey: key)
      } else {
        if let directory = imagesDirectory { try? FileManager.default.removeItem(at: directory) }
        defaults?.removeObject(forKey: key)
        defaults?.removeObject(forKey: patchedAtKey)
        for botId in choiceMarks().keys { defaults?.removeObject(forKey: choicePrefix + botId) }
      }
      WidgetCenter.shared.reloadAllTimelines()
    }
    if json == nil { queue.sync(execute: work) } else { queue.async(execute: work) }
  }

  private static func fileNames(in json: String) -> Set<String> {
    guard let data = json.data(using: .utf8),
      let snapshot = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let bots = snapshot["bots"] as? [[String: Any]]
    else { return [] }
    return Set(bots.compactMap { ($0["avatar"] as? [String: Any])?["file"] as? String })
  }

  private static func writeImages(_ images: [String: String], keeping used: Set<String>) {
    guard let directory = imagesDirectory else { return }
    let files = FileManager.default
    try? files.createDirectory(at: directory, withIntermediateDirectories: true)
    for name in (try? files.contentsOfDirectory(atPath: directory.path)) ?? [] where !used.contains(name) {
      try? files.removeItem(at: directory.appendingPathComponent(name))
    }
    for (name, dataUrl) in images where used.contains(name) {
      // The name is the app's own "<hash>-<length>.jpg"; anything else could escape the folder.
      guard name.range(of: "^[a-z0-9-]+\\.jpg$", options: .regularExpression) != nil else { continue }
      let url = directory.appendingPathComponent(name)
      if files.fileExists(atPath: url.path) { continue }
      if let thumbnail = thumbnail(dataUrl) { try? thumbnail.write(to: url, options: .atomic) }
    }
  }

  /// A JPEG at most 120 pixels across, decoded straight to that size.
  private static func thumbnail(_ dataUrl: String) -> Data? {
    guard let comma = dataUrl.firstIndex(of: ","),
      let data = Data(base64Encoded: String(dataUrl[dataUrl.index(after: comma)...])),
      let source = CGImageSourceCreateWithData(data as CFData, nil)
    else { return nil }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: maxImagePixels,
    ]
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
      return nil
    }
    let output = NSMutableData()
    guard
      let destination = CGImageDestinationCreateWithData(
        output as CFMutableData, UTType.jpeg.identifier as CFString, 1, nil)
    else { return nil }
    CGImageDestinationAddImage(
      destination, image, [kCGImageDestinationLossyCompressionQuality: 0.8] as CFDictionary)
    return CGImageDestinationFinalize(destination) ? output as Data : nil
  }

  /// In milliseconds since 1970, as the app's clock reads; 0 when no push has marked a bot. Read
  /// off `queue`, which a write's photos can hold up: the write checks again on it.
  static func patchedAt() -> Double {
    defaults?.double(forKey: patchedAtKey) ?? 0
  }

  /// The bots widgets were set to show, by when each last drew it; older marks are dropped. Read
  /// off `queue`, which a write's photos can hold up.
  static func choices(maxAge: Double) -> [String: Double] {
    let now = Date().timeIntervalSince1970 * 1000
    var seen: [String: Double] = [:]
    for (botId, at) in choiceMarks() {
      if now - at < maxAge {
        seen[botId] = at
      } else {
        defaults?.removeObject(forKey: choicePrefix + botId)
      }
    }
    return seen
  }

  /// The marks in the App Group's own settings, by bot.
  private static func choiceMarks() -> [String: Double] {
    var marks: [String: Double] = [:]
    let stored = group.flatMap { defaults?.persistentDomain(forName: $0) } ?? [:]
    for (name, value) in stored where name.hasPrefix(choicePrefix) {
      if let at = value as? Double { marks[String(name.dropFirst(choicePrefix.count))] = at }
    }
    return marks
  }

  /// A bot's push while the app is in the background (WidgetSnapshotPatch.swift).
  static func apply(push userInfo: [AnyHashable: Any]) -> Bool {
    let data = userInfo["body"] as? [AnyHashable: Any] ?? userInfo
    return queue.sync { () -> Bool in
      guard let json = defaults?.string(forKey: key),
        let patched = WidgetSnapshotPatch.apply(push: data, to: json)
      else { return false }
      defaults?.set(Date().timeIntervalSince1970 * 1000, forKey: patchedAtKey)
      guard patched != json else { return false }
      defaults?.set(patched, forKey: key)
      WidgetCenter.shared.reloadAllTimelines()
      return true
    }
  }
}

/// Marks a bot on the widgets when its push wakes the app in the background. The app's next
/// inbox read that starts after the mark replaces it (lib/widgets/widget-writer.ts).
public class RakazoWidgetsSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didReceiveRemoteNotification userInfo: [AnyHashable: Any],
    fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
  ) {
    // While the app is open its own snapshot is current.
    guard application.applicationState != .active else {
      completionHandler(.noData)
      return
    }
    completionHandler(WidgetSnapshotStore.apply(push: userInfo) ? .newData : .noData)
  }
}
