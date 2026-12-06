import Foundation
import RakazoTailscaleC
import UIKit

/// The app's own tailnet device: one libtailscale (tsnet) server whose state lives in the app's
/// container. All calls block, so callers run them off the main thread.
final class TailnetNode {
  struct Status {
    var backendState: String
    var authURL: String?
    var deviceName: String?
    var tailnet: String?
    var address: String?
  }

  enum Failure: Error, CustomStringConvertible {
    case libtailscale(String)
    var description: String {
      switch self {
      case .libtailscale(let message): return message
      }
    }
  }

  private let handle: tailscale

  /// Creates and starts the device. Starting never waits for sign-in: without saved keys the
  /// device begins Tailscale's interactive login and its status carries the login URL.
  /// Without `logUpload` the device runs in Tailscale's "no logs, no support" mode: it starts no
  /// uploader to log.tailscale.com and tells the tailnet so.
  init(directory: URL, hostname: String, logUpload: Bool) throws {
    Self.setLogUpload(logUpload)
    if !logUpload { Self.deleteUnsentLogs(in: directory) }
    handle = tailscale_new()
    do {
      try check(tailscale_set_dir(handle, directory.path))
      try check(tailscale_set_hostname(handle, hostname))
      // tsnet's own log lines include the login URL; they must not reach the device log.
      try check(tailscale_set_logfd(handle, -1))
      try check(tailscale_start(handle))
    } catch {
      tailscale_close(handle)
      throw error
    }
  }

  func close() {
    tailscale_close(handle)
  }

  /// Process-wide. Turning uploads off also stops a running device's uploader at once, so call it
  /// before closing that device: closing would otherwise flush its buffered log lines.
  static func setLogUpload(_ on: Bool) {
    tailscale_set_log_upload(on ? 1 : 0)
  }

  /// Log lines buffered for upload while uploads were on (tsnet's `tailscaled.logN.txt`).
  private static func deleteUnsentLogs(in directory: URL) {
    let names = (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
    for name in names where name.hasPrefix("tailscaled.log") && name.hasSuffix(".txt") {
      try? FileManager.default.removeItem(at: directory.appendingPathComponent(name))
    }
  }

  func status() throws -> Status {
    var json: UnsafeMutablePointer<CChar>?
    try check(tailscale_status_json(handle, &json))
    guard let json else { throw Failure.libtailscale("empty status") }
    defer { free(json) }
    let decoded = try JSONDecoder().decode(StatusJSON.self, from: Data(String(cString: json).utf8))
    let dnsName = decoded.Self?.DNSName.flatMap { $0.split(separator: ".").first.map(String.init) }
    return Status(
      backendState: decoded.BackendState,
      authURL: decoded.AuthURL?.isEmpty == false ? decoded.AuthURL : nil,
      deviceName: dnsName?.isEmpty == false ? dnsName : nil,
      tailnet: decoded.CurrentTailnet?.Name,
      address: decoded.Self?.TailscaleIPs?.first { !$0.contains(":") }
    )
  }

  /// Opens a TCP connection over the tailnet. `host` may be a MagicDNS name; the device
  /// resolves it from its own network map. Returns a socket the caller owns.
  func dial(host: String, port: UInt16) throws -> Int32 {
    var conn: tailscale_conn = -1
    let address = host.contains(":") ? "[\(host)]:\(port)" : "\(host):\(port)"
    try check(tailscale_dial(handle, "tcp", address, &conn))
    return conn
  }

  /// Logs the device out of the tailnet.
  func logout() async throws {
    var request = try localAPIRequest("logout")
    request.httpMethod = "POST"
    let session = Self.localAPISession(streaming: false)
    defer { session.finishTasksAndInvalidate() }
    let (_, response) = try await session.data(for: request)
    guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
      throw Failure.libtailscale("logout failed")
    }
  }

  /// Calls `onChange` for each change the device announces (its state, a login URL) until the task
  /// is cancelled. LocalAPI's IPN bus is the only change feed the C API offers. A feed that ends
  /// (iOS can drop a suspended app's connections) is opened again, with `onChange` in between for
  /// what it missed.
  func watchChanges(_ onChange: @escaping @Sendable () -> Void) -> Task<Void, Never> {
    let request = try? localAPIRequest("watch-ipn-bus?mask=8192") // ipn.NotifyNoNetMap
    return Task {
      guard let request else { return }
      var delay: UInt64 = 1
      while !Task.isCancelled {
        let opened = Date()
        let session = Self.localAPISession(streaming: true)
        if let stream = try? await session.bytes(for: request) {
          try? await Self.forEachLine(stream.0, onChange)
        }
        session.invalidateAndCancel()
        if Task.isCancelled { return }
        onChange()
        // A feed that failed at once waits longer each time, up to 30 seconds.
        delay = Date().timeIntervalSince(opened) > 10 ? 1 : min(delay * 2, 30)
        try? await Task.sleep(nanoseconds: delay * NSEC_PER_SEC)
      }
    }
  }

  private static func forEachLine(_ bytes: URLSession.AsyncBytes, _ body: () -> Void) async throws {
    for try await _ in bytes.lines { body() }
  }

  /// A request to LocalAPI, which the C API only serves over the device's loopback HTTP server.
  private func localAPIRequest(_ path: String) throws -> URLRequest {
    var addr = [CChar](repeating: 0, count: 64)
    var proxyCred = [CChar](repeating: 0, count: 33)
    var apiCred = [CChar](repeating: 0, count: 33)
    try check(tailscale_loopback(handle, &addr, addr.count, &proxyCred, &apiCred))
    guard let url = URL(string: "http://\(String(cString: addr))/localapi/v0/\(path)") else {
      throw Failure.libtailscale("bad loopback address")
    }
    var request = URLRequest(url: url)
    request.setValue("localapi", forHTTPHeaderField: "Sec-Tailscale")
    let basic = Data(":\(String(cString: apiCred))".utf8).base64EncodedString()
    request.setValue("Basic \(basic)", forHTTPHeaderField: "Authorization")
    return request
  }

  private static func localAPISession(streaming: Bool) -> URLSession {
    let config = URLSessionConfiguration.ephemeral
    config.connectionProxyDictionary = [:]
    // The change feed stays quiet while nothing changes.
    if streaming { config.timeoutIntervalForRequest = .infinity }
    return URLSession(configuration: config)
  }

  private func check(_ result: Int32) throws {
    guard result != 0 else { return }
    var buffer = [CChar](repeating: 0, count: 512)
    tailscale_errmsg(handle, &buffer, buffer.count)
    let message = String(cString: buffer)
    throw Failure.libtailscale(message.isEmpty ? "libtailscale error \(result)" : message)
  }

  /// `rakazo-` plus the device model, e.g. `rakazo-ipad`: iOS only exposes the model without an entitlement,
  /// and Tailscale adds a suffix when the name is taken.
  @MainActor static func hostname() -> String {
    let model = UIDevice.current.model
    let label = model.lowercased().filter { $0.isLetter || $0.isNumber }
    return "rakazo-\(label.isEmpty ? "device" : label)"
  }
}

// The subset of ipnstate.Status the app shows.
private struct StatusJSON: Decodable {
  struct Peer: Decodable {
    let DNSName: String?
    let TailscaleIPs: [String]?
  }
  struct Tailnet: Decodable {
    let Name: String?
  }
  let BackendState: String
  let AuthURL: String?
  let `Self`: Peer?
  let CurrentTailnet: Tailnet?
}
