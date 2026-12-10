import AppIntents
import Foundation
import WidgetKit

/// Whether a voice chat is on, as the app last said in the App Group (modules/rakazo-voice-chat).
/// The app renews the mark while the call lasts, so one a crash left behind lapses by itself.
enum VoiceChatFlag {
  static let key = VoiceChatControlConstants.activeKey

  static var active: Bool {
    (AppGroup.defaults?.double(forKey: key) ?? 0) > Date().timeIntervalSince1970
  }
}

/// Calls and hang-ups for the app, from whichever process runs the intent: the app, or the widget
/// extension, which cannot reach the app's code. The request waits in the App Group, which only
/// Rakazo can write, so a link can open a chat but never its microphone; a Darwin notification
/// only wakes a running app to look (modules/rakazo-voice-chat reads both).
enum VoiceChatRequest {
  static let callKey = VoiceChatControlConstants.callKey
  static let hangUpKey = VoiceChatControlConstants.hangUpKey
  static let callPosted = VoiceChatControlConstants.callPosted
  static let hangUpPosted = VoiceChatControlConstants.hangUpPosted

  /// Asks the app to call the bot once its chat opens, and answers the chat's link.
  static func call(botId: String, spaceId: String?) -> URL? {
    guard let defaults = AppGroup.defaults else { return nil }
    defaults.set(["botId": botId, "at": String(Date().timeIntervalSince1970)], forKey: callKey)
    post(callPosted)
    return BotsSnapshot.chatLink(botId: botId, spaceId: spaceId)
  }

  /// Ends the app's call; with no app running there is no call, and the control is only redrawn.
  static func hangUp() {
    AppGroup.defaults?.set(Date().timeIntervalSince1970, forKey: hangUpKey)
    AppGroup.defaults?.removeObject(forKey: VoiceChatFlag.key)
    post(hangUpPosted)
    if #available(iOS 18.0, *) { ControlCenter.shared.reloadControls(ofKind: talkToBotKind) }
  }

  static let talkToBotKind = VoiceChatControlConstants.talkToBotKind

  private static func post(_ name: String) {
    CFNotificationCenterPostNotification(
      CFNotificationCenterGetDarwinNotifyCenter(), CFNotificationName(name as CFString), nil, nil,
      true)
  }
}

/// The bot the Talk to Bot control calls. None chosen means the bot whose chat was opened last.
@available(iOS 18.2, *)
struct TalkToBotConfiguration: ControlConfigurationIntent {
  static let title: LocalizedStringResource = "Talk to Bot"
  static let isDiscoverable = false

  @Parameter(title: "Bot", description: "Leave empty to use the chat you opened last.")
  var bot: WidgetBotEntity?
}

/// Opens the app to start a voice chat from the Talk to Bot control. Running in the app target
/// (`openAppWhenRun = true`) lets it verify the signed-in account, resolve an unset control's
/// last-opened chat from the keychain, and open the chat link directly.
@available(iOS 18.2, *)
struct OpenControlVoiceChatIntent: AppIntent {
  static let title: LocalizedStringResource = "Talk to Bot"
  static let isDiscoverable = false
  static let openAppWhenRun = true
  static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

  @Parameter(title: "Bot")
  var bot: WidgetBotEntity?

  init() {}

  init(bot: WidgetBotEntity?) {
    self.bot = bot
  }

  @MainActor
  func perform() async throws -> some IntentResult {
    try await openControlVoiceChat(bot)
    return .result()
  }
}

/// The "Talk to Bot" control's toggle, for Control Center, the Lock Screen and the Action button:
/// on opens the app via `OpenControlVoiceChatIntent` to start a voice chat, off hangs up without
/// opening the app.
@available(iOS 18.2, *)
struct TalkToBotControlIntent: SetValueIntent {
  static let title: LocalizedStringResource = "Talk to Bot"
  static let description = IntentDescription("Start a voice chat with a bot, or hang up.")
  static let isDiscoverable = false
  static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

  @Parameter(title: "Talking")
  var value: Bool

  @Parameter(title: "Bot")
  var bot: WidgetBotEntity?

  init() {}

  init(bot: WidgetBotEntity?) {
    self.bot = bot
  }

  @MainActor
  func perform() async throws -> some IntentResult {
    // A press during a call ends it without opening the app, whichever state the control last showed.
    if !value || VoiceChatFlag.active {
      VoiceChatRequest.hangUp()
      return .result()
    }
    return .result(opensIntent: OpenControlVoiceChatIntent(bot: bot))
  }
}

enum ControlVoiceChatError: Error, CustomLocalizedStringResourceConvertible {
  /// The configured bot no longer belongs to the signed-in account or server.
  case chooseBot
  case unavailable

  var localizedStringResource: LocalizedStringResource {
    switch self {
    case .chooseBot: "Choose a bot for Talk to Bot."
    case .unavailable: "Open Rakazo to start a voice chat."
    }
  }
}
