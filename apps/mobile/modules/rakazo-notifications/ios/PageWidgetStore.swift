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

/// Neither the token nor the endpoint belongs in a WidgetKit entry.
struct PageInstallation: Codable {
  let pageId: String
  let spaceId: String
  let appId: String
  var endpoint: URL
  let token: String
  var reading: PageReading?

  func refresh() async throws -> PageReading? {
    var request = URLRequest(url: endpoint, timeoutInterval: 20)
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    let session = URLSession(configuration: .ephemeral, delegate: NoWidgetRedirect(), delegateQueue: nil)
    defer { session.finishTasksAndInvalidate() }
    let (data, response) = try await session.data(for: request)
    guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
    if http.statusCode == 401 { throw URLError(.userAuthenticationRequired) }
    if (400..<500).contains(http.statusCode) && ![408, 429].contains(http.statusCode) { return nil }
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

  // The extension and the app both write snapshots. Serialize read-modify-write so a
  // late timeline cannot undo a removal, a new approval, or another widget's update.
  private static func edit(_ change: (inout [PageInstallation]) throws -> Void) throws {
    guard let file else { throw URLError(.cannotCreateFile) }
    var coordinationError: NSError?
    var failure: Error?
    NSFileCoordinator().coordinate(writingItemAt: file, error: &coordinationError) { url in
      do {
        var pages: [PageInstallation] = []
        if FileManager.default.fileExists(atPath: url.path) {
          pages = try JSONDecoder().decode([PageInstallation].self, from: Data(contentsOf: url))
        }
        try change(&pages)
        if pages.isEmpty {
          if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
          return
        }
        try JSONEncoder().encode(pages).write(to: url, options: [.atomic, .completeFileProtection])
        var attributes = URLResourceValues()
        attributes.isExcludedFromBackup = true
        var destination = url
        try destination.setResourceValues(attributes)
      } catch { failure = error }
    }
    if let coordinationError { throw coordinationError }
    if let failure { throw failure }
  }

  static func latest(for page: PageInstallation) async -> PageReading? {
    let reading: PageReading?
    do {
      reading = try await page.refresh()
    } catch URLError.userAuthenticationRequired {
      reading = nil
    } catch {
      // A temporary failure keeps the latest successful reading and its original date.
      return all().first { $0.appId == page.appId && $0.endpoint == page.endpoint }?.reading
    }
    do {
      try edit { pages in
        guard let index = pages.firstIndex(where: {
          $0.appId == page.appId && $0.endpoint == page.endpoint
        }) else { throw CancellationError() }
        // Refusals also invalidate concurrent reads that started before revocation.
        if reading != nil && pages[index].reading?.asOf != page.reading?.asOf {
          throw CancellationError()
        }
        pages[index].reading = reading
      }
      return reading
    } catch is CancellationError {
      return all().first { $0.appId == page.appId && $0.endpoint == page.endpoint }?.reading
    } catch {
      return nil
    }
  }

  static func save(_ pageId: String, json: String?) throws {
    try edit { pages in
      pages.removeAll { $0.pageId == pageId }
      if let json {
        let page = try JSONDecoder().decode(PageInstallation.self, from: Data(json.utf8))
        guard page.pageId == pageId, page.reading != nil else { throw URLError(.cannotDecodeContentData) }
        pages.insert(page, at: 0)
      }
    }
    WidgetCenter.shared.reloadTimelines(ofKind: kind)
  }

  static func clear() {
    do { try edit { $0.removeAll() } }
    catch { if let file { try? FileManager.default.removeItem(at: file) } }
    WidgetCenter.shared.reloadTimelines(ofKind: kind)
  }
}
