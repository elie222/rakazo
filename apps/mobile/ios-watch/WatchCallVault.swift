import Foundation
import Security

/// The one place the watch keeps what opens a live call: in its own Keychain, readable only while
/// the watch is unlocked, and never in a backup or on another device.
enum WatchCallVault {
  private static let item: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: "rakazo.watch-call",
    kSecAttrAccount as String: "access",
  ]

  static func load() -> WatchCallAccess? {
    var result: AnyObject?
    let query = item.merging([
      kSecMatchLimit as String: kSecMatchLimitOne, kSecReturnData as String: true,
    ]) { $1 }
    guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
      let data = result as? Data
    else { return nil }
    return try? JSONDecoder().decode(WatchCallAccess.self, from: data)
  }

  static func save(_ access: WatchCallAccess) {
    guard let data = try? JSONEncoder().encode(access) else { return }
    let value: [String: Any] = [
      kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
      kSecValueData as String: data,
    ]
    // Updated in place: a locked watch takes no new item, and would be left without the old one.
    if SecItemUpdate(item as CFDictionary, value as CFDictionary) == errSecItemNotFound {
      SecItemAdd(item.merging(value) { $1 } as CFDictionary, nil)
    }
  }

  static func clear() {
    SecItemDelete(item as CFDictionary)
  }
}
