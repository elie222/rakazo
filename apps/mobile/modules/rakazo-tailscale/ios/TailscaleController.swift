import Expo
import Foundation
import Network
import React
import UIKit
import WebKit

/// Owns the app's tailnet device and routes the app's `*.ts.net` traffic through it while the
/// device runs (see `SocksFront`).
final class TailscaleController: @unchecked Sendable {
  static let shared = TailscaleController()
  private static let enabledKey = "rakazo.tailscale.enabled"
  private static let logUploadKey = "rakazo.tailscale.logUpload"

  var onChange: (([String: Any]) -> Void)?

  private let queue = DispatchQueue(label: "rakazo.tailscale.node")
  private var node: TailnetNode?
  private var lastStatus: TailnetNode.Status?
  private var front: SocksFront?
  private var watch: DispatchSourceTimer?
  private var changes: Task<Void, Never>?
  private var signingOut: Task<[String: Any], Never>?
  private var hostname = "rakazo-device"
  private let snapshotLock = NSLock()
  private var snapshot: [String: Any]?

  static var isSupported: Bool {
    if #available(iOS 17.0, *) { return true }
    return false
  }

  private var enabled: Bool {
    get { UserDefaults.standard.bool(forKey: Self.enabledKey) }
    set { UserDefaults.standard.set(newValue, forKey: Self.enabledKey) }
  }

  /// Whether the device sends Tailscale its diagnostic logs; on by default, as in Tailscale's apps.
  private var logUpload: Bool {
    get { UserDefaults.standard.object(forKey: Self.logUploadKey) as? Bool ?? true }
    set { UserDefaults.standard.set(newValue, forKey: Self.logUploadKey) }
  }

  /// Called from `didFinishLaunching`, before any session exists.
  @MainActor func launch() {
    hostname = TailnetNode.hostname()
    NotificationCenter.default.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: nil) { [weak self] _ in
      self?.front?.resume()
      self?.queue.async {
        guard let self else { return }
        // A launch before the phone's first unlock can't read the device's keys; try again.
        if self.enabled && self.node == nil && Self.isSupported { self.startNode() } else { self.refresh() }
      }
    }
    guard Self.isSupported else { return }
    installRouting()
    // What JS reads while the device starts, so its first read doesn't wait for that.
    snapshotLock.withLock { snapshot = ["state": enabled ? "starting" : "off", "logUpload": logUpload] }
    if enabled { queue.async { self.startNode() } }
  }

  /// JS reads this synchronously, so it returns the last status `queue` described instead of
  /// waiting behind a device that is starting or stopping (closing takes about a second).
  func status() -> [String: Any] {
    snapshotLock.withLock { snapshot } ?? queue.sync { describe() }
  }

  func start() async throws -> [String: Any] {
    guard Self.isSupported else { return describe() }
    // Turned on during a sign-out: starts a new device once the sign-out is done.
    while let pending = queue.sync(execute: { () -> Task<[String: Any], Never>? in
      if let signingOut { return signingOut }
      enabled = true
      return nil
    }) {
      _ = await pending.value
    }
    return try await onQueue {
      if self.node == nil {
        do { try self.startNodeOrThrow() } catch {
          // The switch shows off again, so the device mustn't start by itself later.
          self.enabled = false
          self.emit()
          throw error
        }
      }
      self.refresh()
      return self.describe()
    }
  }

  func stop() async -> [String: Any] {
    enabled = false
    return await onQueueQuietly {
      self.closeNode()
      return self.describe()
    }
  }

  /// Takes effect at once: a running device restarts with the new setting.
  func setLogUpload(_ on: Bool) async throws -> [String: Any] {
    guard Self.isSupported else { return describe() }
    logUpload = on
    return try await onQueue {
      TailnetNode.setLogUpload(on)
      if self.node != nil {
        self.closeNode(announce: false)
        do { try self.startNodeOrThrow() } catch {
          self.emit()
          throw error
        }
      }
      return self.describe()
    }
  }

  /// Logs the device out of the tailnet when it can and deletes its keys and state either way.
  func signOut() async -> [String: Any] {
    let work = queue.sync { () -> Task<[String: Any], Never> in
      if let signingOut { return signingOut }
      enabled = false
      // A device waiting for approval is registered with the tailnet too.
      let current = ["Running", "NeedsMachineAuth"].contains(lastStatus?.backendState ?? "") ? node : nil
      let work = Task { () -> [String: Any] in
        if let current {
          try? await current.logout()
        }
        return await self.onQueueQuietly {
          self.closeNode()
          try? FileManager.default.removeItem(at: Self.stateDirectory())
          self.signingOut = nil
          return self.describe()
        }
      }
      signingOut = work
      return work
    }
    return await work.value
  }

  // MARK: node (on `queue`)

  private func startNode() {
    do { try startNodeOrThrow() } catch { emit() }
  }

  private func startNodeOrThrow() throws {
    guard node == nil else { return }
    node = try TailnetNode(directory: try Self.prepareStateDirectory(), hostname: hostname, logUpload: logUpload)
    changes = node?.watchChanges { [weak self] in self?.queue.async { self?.refresh() } }
    refresh()
  }

  private func closeNode(announce: Bool = true) {
    watch?.cancel()
    watch = nil
    changes?.cancel()
    changes = nil
    front?.setRoute(viaTailnet: false)
    node?.close()
    node = nil
    lastStatus = nil
    if announce { emit() }
  }

  /// Reads the device's status: on each change the device announces, and every second while it is
  /// still signing in or connecting; foregrounding and each tailnet connection check too.
  private func refresh() {
    guard let node else { return }
    let next = try? node.status()
    let running = next?.backendState == "Running"
    if running != (lastStatus?.backendState == "Running") { front?.setRoute(viaTailnet: running) }
    let changed = next?.backendState != lastStatus?.backendState
      || next?.authURL != lastStatus?.authURL
      || next?.deviceName != lastStatus?.deviceName
      || next?.address != lastStatus?.address
    lastStatus = next
    if changed { emit() }
    if next?.backendState == "Running" {
      watch?.cancel()
      watch = nil
    } else if watch == nil {
      let timer = DispatchSource.makeTimerSource(queue: queue)
      timer.schedule(deadline: .now() + 1, repeating: 1)
      timer.setEventHandler { [weak self] in self?.refresh() }
      timer.resume()
      watch = timer
    }
  }

  private func emit() {
    let snapshot = describe()
    DispatchQueue.main.async { self.onChange?(snapshot) }
  }

  private func describe() -> [String: Any] {
    guard Self.isSupported else { return ["state": "unsupported"] }
    var result: [String: Any] = ["logUpload": logUpload]
    guard node != nil else {
      result["state"] = "off"
      snapshotLock.withLock { snapshot = result }
      return result
    }
    switch lastStatus?.backendState {
    case "Running": result["state"] = "connected"
    case "NeedsLogin" where lastStatus?.authURL != nil: result["state"] = "needsLogin"
    case "NeedsMachineAuth": result["state"] = "needsApproval"
    default: result["state"] = "starting"
    }
    if let url = lastStatus?.authURL, result["state"] as? String == "needsLogin" { result["loginUrl"] = url }
    if let name = lastStatus?.deviceName { result["deviceName"] = name }
    if let tailnet = lastStatus?.tailnet { result["tailnet"] = tailnet }
    if let address = lastStatus?.address { result["address"] = address }
    snapshotLock.withLock { snapshot = result }
    return result
  }

  private func dial(host: String, port: UInt16) throws -> Int32 {
    guard let node = queue.sync(execute: { node }) else { throw POSIXError(.ENETDOWN) }
    // tsnet's dial waits without a deadline while the device isn't running, so a device that
    // dropped out (an expired key, removed in the admin console) fails here instead, and the
    // refresh moves the route and the status off the tailnet.
    guard (try? node.status())?.backendState == "Running" else {
      queue.async { self.refresh() }
      throw POSIXError(.ENETDOWN)
    }
    return try node.dial(host: host, port: port)
  }

  // MARK: routing

  /// Gives a session created elsewhere in the app the same ts.net route.
  func applyRouting(to configuration: URLSessionConfiguration) {
    if #available(iOS 17.0, *), let proxy = proxyConfiguration?() {
      configuration.proxyConfigurations = [proxy]
    }
  }

  @available(iOS 17.0, *)
  private var proxyConfiguration: (() -> ProxyConfiguration)? {
    get { proxyFactory as? () -> ProxyConfiguration }
    set { proxyFactory = newValue }
  }
  private var proxyFactory: Any?

  /// Points the app's sessions and WebViews at the front, before any of them exists. The front
  /// connects directly while the device is off; while its port is closed, the system does.
  @MainActor private func installRouting() {
    guard #available(iOS 17.0, *),
          let front = try? SocksFront(dialer: { [weak self] host, port in
            guard let self else { throw POSIXError(.ENETDOWN) }
            return try self.dial(host: host, port: port)
          })
    else { return }
    self.front = front
    let proxy = { () -> ProxyConfiguration in
      var config = ProxyConfiguration(
        socksv5Proxy: .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: front.port)!))
      config.applyCredential(username: front.username, password: front.password)
      config.matchDomains = ["ts.net"]
      config.allowFailover = true
      return config
    }
    proxyConfiguration = proxy
    // The same settings expo/fetch and React Native use without a provider, plus the proxy.
    let sessionConfiguration: () -> URLSessionConfiguration = {
      let config = URLSessionConfiguration.default
      config.httpShouldSetCookies = true
      config.httpCookieAcceptPolicy = .always
      config.httpCookieStorage = HTTPCookieStorage.shared
      if Bundle.main.infoDictionary?["ReactNetworkForceWifiOnly"] as? Bool == true {
        config.allowsCellularAccess = false
      }
      config.proxyConfigurations = [proxy()]
      return config
    }
    ExpoFetchCustomExtension.setCustomURLSessionConfigurationProvider(sessionConfiguration)
    RCTSetCustomNSURLSessionConfigurationProvider(sessionConfiguration)
    WKWebsiteDataStore.default().proxyConfigurations = [proxy()]
  }

  // MARK: state directory

  private static func stateDirectory() -> URL {
    FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("rakazo-tailscale", isDirectory: true)
  }

  /// The device's keys stay on this device: excluded from backups, readable after first unlock
  /// so the app can connect while the phone is locked.
  private static func prepareStateDirectory() throws -> URL {
    var url = stateDirectory()
    try FileManager.default.createDirectory(
      at: url, withIntermediateDirectories: true,
      attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try url.setResourceValues(values)
    return url
  }

  // MARK: queue helpers

  private func onQueue<T>(_ work: @escaping () throws -> T) async throws -> T {
    try await withCheckedThrowingContinuation { continuation in
      queue.async { continuation.resume(with: Result { try work() }) }
    }
  }

  private func onQueueQuietly<T>(_ work: @escaping () -> T) async -> T {
    await withCheckedContinuation { continuation in
      queue.async { continuation.resume(returning: work()) }
    }
  }
}
