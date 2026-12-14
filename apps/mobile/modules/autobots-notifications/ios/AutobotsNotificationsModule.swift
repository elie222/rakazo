import ExpoModulesCore
import Security

/// Created at application launch, before the JavaScript bridge exists.
public class AutobotsWorkActivitySubscriber: ExpoAppDelegateSubscriber {
  public func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
    if #available(iOS 18.0, *) { WorkActivities.shared.observe() }
    return true
  }
}

/// The signed-in session, kept in the keychain so work cards can reach the server from the background.
final class SavedSession: NSObject, URLSessionTaskDelegate {
  static let shared = SavedSession()
  private lazy var session = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: nil)
  private static let credentialKey = "autobots.work-session"
  func configure(_ base: String, headers: [String: String]) {
    let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "autobots.work", kSecAttrAccount as String: Self.credentialKey]
    SecItemDelete(query as CFDictionary)
    guard let data = try? JSONSerialization.data(withJSONObject: ["base": base, "headers": headers]) else { return }
    var value = query
    value[kSecValueData as String] = data
    // A card started in the background needs this session before the phone is unlocked again.
    value[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    SecItemAdd(value as CFDictionary, nil)
  }
  func clear() {
    SecItemDelete([kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "autobots.work", kSecAttrAccount as String: Self.credentialKey] as CFDictionary)
  }
  private func savedSession() -> (base: String, headers: [String: String])? {
    let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "autobots.work", kSecAttrAccount as String: Self.credentialKey,
      kSecMatchLimit as String: kSecMatchLimitOne, kSecReturnData as String: true]
    var result: AnyObject?
    guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
      let data = result as? Data,
      let saved = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let base = saved["base"] as? String, let headers = saved["headers"] as? [String: String]
    else { return nil }
    return (base, headers)
  }
  /// Calls the server with the saved session, from the background too. `done` gets the output on
  /// the main queue, or nil when the call did not go through.
  func send(_ procedure: String, _ input: [String: String], done: (([String: Any]?) -> Void)? = nil) {
    guard let saved = savedSession(),
      let url = URL(string: saved.base.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "/rpc/" + procedure)
    else { done?(nil); return }
    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.timeoutInterval = 8
    for (name, value) in saved.headers { request.setValue(value, forHTTPHeaderField: name) }
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue("autobots://", forHTTPHeaderField: "Origin")
    request.httpBody = try? JSONSerialization.data(withJSONObject: ["json": input])
    let task = UIApplication.shared.beginBackgroundTask(expirationHandler: nil)
    session.dataTask(with: request) { data, response, _ in
      let ok = (response as? HTTPURLResponse)?.statusCode == 200
      let output = ok
        ? (data.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any])?["json"] as? [String: Any]
        : nil
      DispatchQueue.main.async {
        done?(output)
        if task != .invalid { UIApplication.shared.endBackgroundTask(task) }
      }
    }.resume()
  }
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
  }
}

public class AutobotsNotificationsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AutobotsNotifications")
    Events("onWorkActivityToken", "onWorkActivityStartToken")
    OnCreate {
      if #available(iOS 18.0, *) {
        WorkActivities.shared.onToken = { [weak self] token, request in
          self?.sendEvent("onWorkActivityToken", ["token": token, "request": request])
        }
        WorkActivities.shared.onStartToken = { [weak self] token in
          self?.sendEvent("onWorkActivityStartToken", ["token": token])
        }
        WorkActivities.shared.observe()
      }
    }
    Function("invalidateWatchChat") { (kind: String, spaceId: String?) in
      NotificationCenter.default.post(
        name: Notification.Name("AutobotsWatchChatChanged"), object: kind,
        userInfo: spaceId.map { ["spaceId": $0] })
    }
    AsyncFunction("configureSession") { (base: String, headers: [String: String]) in SavedSession.shared.configure(base, headers: headers) }.runOnQueue(.main)
    AsyncFunction("clearSession") { SavedSession.shared.clear() }.runOnQueue(.main)
    AsyncFunction("startWorkActivity") { (title: String, spaceId: String, botId: String?, groupId: String?) in
      if #available(iOS 18.0, *) {
        // A group's bot is known only once the server's first update names it.
        let name = title.isEmpty
          ? Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? ""
          : title
        WorkActivities.shared.start(.init(
          status: .working, title: name, line: "", spaceId: spaceId, botId: botId, groupId: groupId))
      }
    }.runOnQueue(.main)
    AsyncFunction("refreshWorkActivity") {
      if #available(iOS 18.0, *) {
        WorkActivities.shared.refreshStartToken()
        WorkActivities.shared.refresh()
      }
    }.runOnQueue(.main)
    AsyncFunction("endWorkActivity") {
      if #available(iOS 18.0, *) { WorkActivities.shared.end() }
    }.runOnQueue(.main)
    AsyncFunction("endUnfollowedWorkActivity") { (request: Int) in
      if #available(iOS 18.0, *) { WorkActivities.shared.endUnfollowed(request) }
    }.runOnQueue(.main)
  }
}
