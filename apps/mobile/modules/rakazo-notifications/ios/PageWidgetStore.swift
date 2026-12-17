import Foundation
import WidgetKit

struct PageReading: Codable {
  struct Item: Codable {
    let label: String
    let value: String
  }
  let title: String
  let layout: String
  let items: [Item]
  let asOf: String
}

/// Only the containing app writes the protected file. A timeline finishing after sign-out
/// cannot recreate it. Neither the token nor the endpoint belongs in a WidgetKit entry.
struct PageInstallation: Codable {
  let pageId: String
  let appId: String
  let endpoint: URL
  let token: String
  var reading: PageReading?

  func refresh() async throws -> PageReading? {
    var request = URLRequest(url: endpoint, timeoutInterval: 20)
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    let session = URLSession(configuration: .ephemeral, delegate: NoWidgetRedirect(), delegateQueue: nil)
    defer { session.finishTasksAndInvalidate() }
    let (data, response) = try await session.data(for: request)
    guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
    if (400..<500).contains(http.statusCode) && http.statusCode != 429 { return nil }
    guard http.statusCode == 200 else { throw URLError(.badServerResponse) }
    return try JSONDecoder().decode(PageReading.self, from: data)
  }
}

private final class NoWidgetRedirect: NSObject, URLSessionTaskDelegate {
  func urlSession(_ session: URLSession, task: URLSessionTask,
                  willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                  completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
    completionHandler(nil)
  }
}

enum PageWidgetStore {
  static let kind = "PageWidget"
  private static var file: URL? {
    guard let bundle = Bundle.main.bundleIdentifier else { return nil }
    let host = bundle.hasSuffix(".widgets") ? String(bundle.dropLast(".widgets".count)) : bundle
    return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.\(host)")?
      .appendingPathComponent("page-widgets.json")
  }

  static func all() -> [PageInstallation] {
    guard let file, let data = try? Data(contentsOf: file) else { return [] }
    return (try? JSONDecoder().decode([PageInstallation].self, from: data)) ?? []
  }

  static func save(_ pageId: String, json: String?) throws {
    guard var file else { throw URLError(.cannotCreateFile) }
    var pages = all().filter { $0.pageId != pageId }
    if let json {
      let page = try JSONDecoder().decode(PageInstallation.self, from: Data(json.utf8))
      guard page.pageId == pageId, page.reading != nil else { throw URLError(.cannotDecodeContentData) }
      pages.insert(page, at: 0)
    }
    try JSONEncoder().encode(pages).write(to: file, options: [.atomic, .completeFileProtection])
    var attributes = URLResourceValues()
    attributes.isExcludedFromBackup = true
    try file.setResourceValues(attributes)
    WidgetCenter.shared.reloadTimelines(ofKind: kind)
  }

  static func clear() {
    if let file { try? FileManager.default.removeItem(at: file) }
    WidgetCenter.shared.reloadTimelines(ofKind: kind)
  }
}
