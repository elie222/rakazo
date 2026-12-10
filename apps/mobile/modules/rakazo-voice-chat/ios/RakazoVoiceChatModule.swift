import ExpoModulesCore
import WidgetKit

/// Hands the "Start Voice Chat" Shortcuts action to the chat screen. The request lives in the app's
/// own storage, so a link can open a chat but never its microphone. Also tells the Talk to Bot
/// control whether a call is on, and hands it the control's hang-up.
public class RakazoVoiceChatModule: Module {
  private static let key = "rakazo.pending_voice_chat"
  private static let maxAge: TimeInterval = 30
  /// Read by the control (ios-intents/RakazoControlIntents.swift) from the App Group.
  private static let activeKey = "rakazo.voice_chat_active"
  private static let controlKind = "com.rakazo.control.talk-to-bot"
  private var observers: [NSObjectProtocol] = []

  public func definition() -> ModuleDefinition {
    Name("RakazoVoiceChat")
    Events("onPendingVoiceChat", "onEndVoiceChat")

    OnStartObserving {
      let center = NotificationCenter.default
      self.observers = [
        center.addObserver(forName: Notification.Name("RakazoPendingVoiceChat"), object: nil, queue: .main) {
          [weak self] _ in self?.sendEvent("onPendingVoiceChat", [:])
        },
        center.addObserver(forName: Notification.Name("RakazoEndVoiceChat"), object: nil, queue: .main) {
          [weak self] _ in self?.sendEvent("onEndVoiceChat", [:])
        },
      ]
      // Covers a request posted while the observer was being set up.
      if UserDefaults.standard.dictionary(forKey: Self.key) != nil {
        self.sendEvent("onPendingVoiceChat", [:])
      }
    }

    OnStopObserving {
      for observer in self.observers { NotificationCenter.default.removeObserver(observer) }
      self.observers = []
    }

    /// True once, for the bot the action asked to call, while the request is fresh.
    Function("takePendingVoiceChat") { (botId: String) -> Bool in
      let defaults = UserDefaults.standard
      guard let request = defaults.dictionary(forKey: Self.key) as? [String: String],
        request["botId"] == botId
      else { return false }
      defaults.removeObject(forKey: Self.key)
      guard let at = request["at"].flatMap(Double.init) else { return false }
      return Date().timeIntervalSince1970 - at <= Self.maxAge
    }

    /// Whether a voice chat is on, for the control to offer Hang Up.
    Function("setVoiceChatActive") { (active: Bool) in
      guard let bundle = Bundle.main.bundleIdentifier,
        let shared = UserDefaults(suiteName: "group.\(bundle)"),
        shared.bool(forKey: Self.activeKey) != active
      else { return }
      shared.set(active, forKey: Self.activeKey)
      if #available(iOS 18.0, *) { ControlCenter.shared.reloadControls(ofKind: Self.controlKind) }
    }
  }
}
