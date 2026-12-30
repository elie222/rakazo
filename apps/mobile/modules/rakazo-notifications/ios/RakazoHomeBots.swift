import CryptoKit
import Foundation
import ImageIO
import UIKit
import WebKit
import WidgetKit

/// Stores the widget's bot list in the App Group and caches resized avatar PNGs on disk so
/// UserDefaults stays small and WidgetKit stays within its image memory budget.
@available(iOS 18.0, *)
final class HomeBotsStore: @unchecked Sendable {
  static let shared = HomeBotsStore()
  private static let avatarPixels = 162
  private static let maxSvgRendersPerPass = 30
  private let queue = DispatchQueue(label: "com.rakazo.home-bots", qos: .utility)
  private let lock = NSLock()
  private var generation = 0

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
    var avatarKey: String?
    let unread: Bool
    let working: Bool
    let waiting: Bool
    let snoozedUntilMs: Double?
  }

  private struct PendingSvg {
    let index: Int
    let key: String
    let fileName: String
    let fileUrl: URL
    let dataUri: String
  }

  func save(_ json: String?) {
    let current = nextGeneration()
    queue.async {
      self.persist(json, generation: current)
    }
  }

  private func nextGeneration() -> Int {
    lock.lock()
    defer { lock.unlock() }
    generation += 1
    return generation
  }

  private func isCurrent(_ value: Int) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return generation == value
  }

  private func persist(_ json: String?, generation: Int) {
    guard isCurrent(generation), let bundle = Bundle.main.bundleIdentifier else { return }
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
    var pendingSvgs: [PendingSvg] = []
    stored.reserveCapacity(incoming.count)

    for (index, bot) in incoming.enumerated() {
      var avatarKey: String?
      if let folder, let dataUri = bot.avatar, Self.safeToken(bot.id) {
        let key = Self.hashKey(dataUri)
        let fileName = "\(bot.id)-\(key).png"
        let fileUrl = folder.appendingPathComponent(fileName)
        if FileManager.default.fileExists(atPath: fileUrl.path) {
          keptFiles.insert(fileName)
          avatarKey = key
        } else if dataUri.hasPrefix("data:image/svg+xml,") {
          if pendingSvgs.count < Self.maxSvgRendersPerPass {
            pendingSvgs.append(PendingSvg(
              index: index, key: key, fileName: fileName, fileUrl: fileUrl, dataUri: dataUri
            ))
          }
        } else if Self.writeRasterThumbnail(dataUri, to: fileUrl, in: folder) {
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

    if let folder, pendingSvgs.isEmpty {
      Self.prune(folder, keeping: keptFiles)
    }
    Self.commit(stored, to: defaults)

    guard let folder, !pendingSvgs.isEmpty else { return }
    Task { @MainActor in
      await self.renderPendingSvgs(
        pendingSvgs,
        stored: stored,
        keptFiles: keptFiles,
        generation: generation,
        group: group,
        folder: folder
      )
    }
  }

  @MainActor
  private func renderPendingSvgs(
    _ pending: [PendingSvg],
    stored: [StoredBot],
    keptFiles: Set<String>,
    generation: Int,
    group: String,
    folder: URL
  ) async {
    guard isCurrent(generation) else { return }
    let snapshotter = SvgSnapshotter()
    var updated = stored
    var kept = keptFiles
    var renderedAny = false

    for item in pending {
      guard isCurrent(generation) else { return }
      if let png = await snapshotter.render(dataUri: item.dataUri) {
        if Self.writePng(png, to: item.fileUrl, in: folder) {
          updated[item.index].avatarKey = item.key
          kept.insert(item.fileName)
          renderedAny = true
        }
      }
    }

    queue.async {
      guard self.isCurrent(generation), let defaults = UserDefaults(suiteName: group) else { return }
      Self.prune(folder, keeping: kept)
      if renderedAny {
        Self.commit(updated, to: defaults)
      }
    }
  }

  private static func commit(_ stored: [StoredBot], to defaults: UserDefaults) {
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

  private static func writeRasterThumbnail(_ dataUri: String, to fileUrl: URL, in folder: URL) -> Bool {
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
    return writePng(png, to: fileUrl, in: folder)
  }

  private static func writePng(_ png: Data, to fileUrl: URL, in folder: URL) -> Bool {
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

/// Short-lived offscreen WebView that rasterizes built-in SVG avatars with JS and network disabled.
@available(iOS 18.0, *)
@MainActor
private final class SvgSnapshotter: NSObject, WKNavigationDelegate {
  private static let pointSide: CGFloat = 54
  private let webView: WKWebView
  private var continuation: CheckedContinuation<Bool, Never>?
  private var timeoutTask: Task<Void, Never>?

  override init() {
    let config = WKWebViewConfiguration()
    config.defaultWebpagePreferences.allowsContentJavaScript = false
    webView = WKWebView(frame: CGRect(x: 0, y: 0, width: Self.pointSide, height: Self.pointSide), configuration: config)
    webView.isOpaque = false
    webView.backgroundColor = .clear
    webView.scrollView.backgroundColor = .clear
    super.init()
    webView.navigationDelegate = self
  }

  func render(dataUri: String) async -> Data? {
    guard dataUri.hasPrefix("data:image/svg+xml,"),
      !dataUri.contains("\""), !dataUri.contains("<"), !dataUri.contains(">"),
      !dataUri.contains("\n"), !dataUri.contains("\r")
    else { return nil }

    let html = """
      <!doctype html><html><head>\
      <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0">\
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">\
      <style>html,body{margin:0;padding:0;width:54px;height:54px;background:transparent;overflow:hidden;display:flex;align-items:center;justify-content:center}img{width:48px;height:48px;object-fit:contain;display:block}</style>\
      </head><body><img src="\(dataUri)"></body></html>
      """

    let loaded = await loadHtml(html)
    guard loaded else { return nil }

    let snapshotConfig = WKSnapshotConfiguration()
    snapshotConfig.rect = CGRect(x: 0, y: 0, width: Self.pointSide, height: Self.pointSide)
    snapshotConfig.snapshotWidth = NSNumber(value: Double(Self.pointSide))
    guard let image = try? await webView.takeSnapshot(configuration: snapshotConfig) else { return nil }
    return image.pngData()
  }

  private func loadHtml(_ html: String) async -> Bool {
    await withCheckedContinuation { continuation in
      self.continuation = continuation
      webView.loadHTMLString(html, baseURL: nil)
      timeoutTask?.cancel()
      timeoutTask = Task { @MainActor in
        try? await Task.sleep(nanoseconds: 5_000_000_000)
        guard !Task.isCancelled else { return }
        self.finishLoad(false)
      }
    }
  }

  private func finishLoad(_ ok: Bool) {
    timeoutTask?.cancel()
    timeoutTask = nil
    guard let continuation else { return }
    self.continuation = nil
    continuation.resume(returning: ok)
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    finishLoad(true)
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    finishLoad(false)
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    finishLoad(false)
  }
}
