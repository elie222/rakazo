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
  /// The widgets draw a photo at most 72 points across, at most 120 pixels here.
  private static let maxImagePixels = 120
  private static let queue = DispatchQueue(label: "com.rakazo.widget-snapshot")

  // The app's group is "group.<bundle id>", as the watch app's is.
  private static var group: String? { Bundle.main.bundleIdentifier.map { "group.\($0)" } }
  private static var defaults: UserDefaults? { group.flatMap { UserDefaults(suiteName: $0) } }
  private static var imagesDirectory: URL? {
    group.flatMap { FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: $0) }?
      .appendingPathComponent("widget-avatars", isDirectory: true)
  }

  /// Saves the snapshot, or clears it and every photo on sign-out. `images` holds the photos
  /// the app has not handed over since it started, by file name, as data URLs; a photo no bot
  /// names any more is deleted.
  static func write(_ json: String?, images: [String: String]) {
    queue.async {
      if let json {
        writeImages(images, keeping: fileNames(in: json))
        defaults?.set(json, forKey: key)
      } else {
        if let directory = imagesDirectory { try? FileManager.default.removeItem(at: directory) }
        defaults?.removeObject(forKey: key)
      }
      WidgetCenter.shared.reloadAllTimelines()
    }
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

  /// A bot's push while the app is in the background: the bot now needs the user (help or
  /// takeover) or has finished (completion or failure). Only its state, unread mark and time
  /// change; the push's words may be someone else's, so the preview waits for the app.
  static func apply(push userInfo: [AnyHashable: Any]) -> Bool {
    let data = userInfo["body"] as? [AnyHashable: Any] ?? userInfo
    guard data["groupId"] == nil, let kind = data["kind"] as? String,
      let botId = data["botId"] as? String
    else { return false }
    let needsYou = kind == "help" || kind == "takeover"
    guard needsYou || kind == "completion" || kind == "failure" else { return false }
    return queue.sync { () -> Bool in
      guard let json = defaults?.string(forKey: key), let raw = json.data(using: .utf8),
        var snapshot = (try? JSONSerialization.jsonObject(with: raw)) as? [String: Any],
        var bots = snapshot["bots"] as? [[String: Any]],
        let index = bots.firstIndex(where: {
          $0["id"] as? String == botId
            && (data["spaceId"] == nil || $0["spaceId"] as? String == data["spaceId"] as? String)
        })
      else { return false }
      var bot = bots[index]
      let wasWaiting = bot["state"] as? String == "waiting"
      let labels = snapshot["labels"] as? [String: String]
      bot["state"] = needsYou ? "waiting" : "idle"
      bot["activity"] = needsYou ? labels?["waiting"] : nil
      bot["unread"] = true
      let now = ISO8601DateFormatter().string(from: Date())
      bot["updatedAt"] = now
      // The same order the app writes: needs you first, then working, then the rest.
      bots.remove(at: index)
      let rank = ["waiting": 0, "working": 1]
      let mine = rank[bot["state"] as? String ?? ""] ?? 2
      let at = bots.firstIndex { (rank[$0["state"] as? String ?? ""] ?? 2) >= mine } ?? bots.count
      bots.insert(bot, at: at)
      let waiting = snapshot["waiting"] as? Int ?? 0
      snapshot["waiting"] = max(0, waiting + (needsYou ? (wasWaiting ? 0 : 1) : (wasWaiting ? -1 : 0)))
      snapshot["bots"] = bots
      snapshot["updatedAt"] = now
      guard let patched = try? JSONSerialization.data(withJSONObject: snapshot),
        let text = String(data: patched, encoding: .utf8)
      else { return false }
      defaults?.set(text, forKey: key)
      WidgetCenter.shared.reloadAllTimelines()
      return true
    }
  }
}

/// Marks a bot on the widgets when its push wakes the app in the background. The app's own
/// snapshot replaces the mark when it next opens.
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
