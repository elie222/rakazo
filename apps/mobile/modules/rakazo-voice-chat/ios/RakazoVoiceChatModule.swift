import ExpoModulesCore
import WidgetKit

/// Hands the "Start Voice Chat" Shortcuts action and the Talk to Bot control to the chat screen,
/// and tells the control whether a call is on. Requests wait in the App Group, which only Rakazo
/// can write, so a link can open a chat but never its microphone; the control may run in the
/// widget extension, so a Darwin notification wakes a running app to look
/// (ios-intents/RakazoControlIntents.swift writes them).
public class RakazoVoiceChatModule: Module {
  private static let callKey = VoiceChatControlConstants.callKey
  private static let hangUpKey = VoiceChatControlConstants.hangUpKey
  private static let callPosted = VoiceChatControlConstants.callPosted
  private static let hangUpPosted = VoiceChatControlConstants.hangUpPosted
  /// A request older than this was not meant for the call now on screen.
  private static let maxAge: TimeInterval = 30
  /// Until when the control offers Hang Up; renewed while the call lasts, so it lapses after a crash.
  private static let activeKey = VoiceChatControlConstants.activeKey
  private static let activeFor: TimeInterval = 120
  private static let renewEvery: TimeInterval = 60
  private static let controlKind = VoiceChatControlConstants.talkToBotKind

  /// Written into Info.plist by plugins/with-app-intents.js, which owns the name.
  private static var shared: UserDefaults? {
    (Bundle.main.object(forInfoDictionaryKey: "RakazoAppGroup") as? String)
      .flatMap { UserDefaults(suiteName: $0) }
  }

  private var observing = false
  private var heartbeat: DispatchSourceTimer?
  /// When the call now on began, as the app reported it; nil with no call on.
  private var callStartedAt: TimeInterval?

  public func definition() -> ModuleDefinition {
    Name("RakazoVoiceChat")
    Events("onPendingVoiceChat", "onEndVoiceChat")

    OnStartObserving {
      let center = CFNotificationCenterGetDarwinNotifyCenter()
      let observer = Unmanaged.passUnretained(self).toOpaque()
      for name in [Self.callPosted, Self.hangUpPosted] {
        CFNotificationCenterAddObserver(
          center, observer,
          { _, observer, name, _, _ in
            guard let observer, let name = name?.rawValue as String? else { return }
            let module = Unmanaged<RakazoVoiceChatModule>.fromOpaque(observer).takeUnretainedValue()
            DispatchQueue.main.async { module.received(name) }
          }, name as CFString, nil, .deliverImmediately)
      }
      self.observing = true
      // Covers a request posted while the observer was being set up.
      if Self.shared?.dictionary(forKey: Self.callKey) != nil {
        self.sendEvent("onPendingVoiceChat", [:])
      }
    }

    OnStopObserving {
      self.stopObserving()
    }

    OnDestroy {
      self.stopObserving()
      self.heartbeat?.cancel()
    }

    /// True once, for the bot the request asked to call, while the request is fresh.
    Function("takePendingVoiceChat") { (botId: String) -> Bool in
      guard let defaults = Self.shared,
        let request = defaults.dictionary(forKey: Self.callKey) as? [String: String],
        request["botId"] == botId
      else { return false }
      defaults.removeObject(forKey: Self.callKey)
      guard let at = request["at"].flatMap(Double.init) else { return false }
      return Date().timeIntervalSince1970 - at <= Self.maxAge
    }

    /// Whether a voice chat is on, for the control to offer Hang Up.
    Function("setVoiceChatActive") { (active: Bool) in
      DispatchQueue.main.async { self.setActive(active) }
    }
  }

  private func stopObserving() {
    guard observing else { return }
    observing = false
    CFNotificationCenterRemoveEveryObserver(
      CFNotificationCenterGetDarwinNotifyCenter(), Unmanaged.passUnretained(self).toOpaque())
  }

  private func received(_ name: String) {
    if name == Self.callPosted {
      sendEvent("onPendingVoiceChat", [:])
      return
    }
    // Only a hang-up Rakazo asked for just now ends the call: any app can post the notification.
    guard let defaults = Self.shared, let at = defaults.object(forKey: Self.hangUpKey) as? Double
    else { return }
    defaults.removeObject(forKey: Self.hangUpKey)
    // A hang-up asked for before this call began was for an earlier one, and never ends this one.
    if let startedAt = callStartedAt, at < startedAt { return }
    if Date().timeIntervalSince1970 - at <= Self.maxAge { sendEvent("onEndVoiceChat", [:]) }
  }

  private func setActive(_ active: Bool) {
    callStartedAt = active ? callStartedAt ?? Date().timeIntervalSince1970 : nil
    heartbeat?.cancel()
    heartbeat = nil
    guard let defaults = Self.shared else { return }
    let wasActive = defaults.double(forKey: Self.activeKey) > Date().timeIntervalSince1970
    if active {
      let renew = {
        defaults.set(Date().timeIntervalSince1970 + Self.activeFor, forKey: Self.activeKey)
      }
      renew()
      let timer = DispatchSource.makeTimerSource(queue: .main)
      timer.schedule(deadline: .now() + Self.renewEvery, repeating: Self.renewEvery)
      timer.setEventHandler(handler: renew)
      timer.resume()
      heartbeat = timer
    } else {
      defaults.removeObject(forKey: Self.activeKey)
    }
    if wasActive != active, #available(iOS 18.0, *) {
      ControlCenter.shared.reloadControls(ofKind: Self.controlKind)
    }
  }
}
