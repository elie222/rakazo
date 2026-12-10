import AppIntents
import Foundation
import WidgetKit

/// Whether a voice chat is on, as the app last said in the App Group (modules/rakazo-voice-chat).
/// The app renews the mark while the call lasts, so one a crash left behind lapses by itself.
enum VoiceChatFlag {
  static let key = "rakazo.voice_chat_until"

  static var active: Bool {
    (AppGroup.defaults?.double(forKey: key) ?? 0) > Date().timeIntervalSince1970
  }
}

/// Calls and hang-ups for the app, from whichever process runs the intent: the app, or the widget
/// extension, which cannot reach the app's code. The request waits in the App Group, which only
/// Rakazo can write, so a link can open a chat but never its microphone; a Darwin notification
/// only wakes a running app to look (modules/rakazo-voice-chat reads both).
enum VoiceChatRequest {
  static let callKey = "rakazo.pending_voice_chat"
  static let hangUpKey = "rakazo.voice_chat_hang_up"
  static let callPosted = "com.rakazo.voice-chat.call"
  static let hangUpPosted = "com.rakazo.voice-chat.hang-up"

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

  static let talkToBotKind = "com.rakazo.control.talk-to-bot"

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

/// The "Talk to Bot" control's toggle, for Control Center, the Lock Screen and the Action button:
/// on opens the bot's chat and starts a voice chat, off hangs up without opening the app. It runs
/// in the app or in the widget extension; only finding the last chat for an unset control
/// differs (`controlVoiceChatTarget`, in RakazoIntents.swift and RakazoControls.swift).
@available(iOS 18.2, *)
struct TalkToBotControlIntent: SetValueIntent {
  static let title: LocalizedStringResource = "Talk to Bot"
  static let description = IntentDescription("Start a voice chat with a bot, or hang up.")
  static let isDiscoverable = false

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
    // A press during a call ends it, whichever state the control last showed.
    if !value || VoiceChatFlag.active {
      VoiceChatRequest.hangUp()
      return .result()
    }
    let target = try await controlVoiceChatTarget(bot)
    guard let link = VoiceChatRequest.call(botId: target.botId, spaceId: target.spaceId) else {
      throw ControlVoiceChatError.unavailable
    }
    return .result(opensIntent: OpenURLIntent(link))
  }
}

enum ControlVoiceChatError: Error, CustomLocalizedStringResourceConvertible {
  /// The widget extension cannot read the chat opened last, which the app keeps in its keychain.
  case chooseBot
  case unavailable

  var localizedStringResource: LocalizedStringResource {
    switch self {
    case .chooseBot: "Choose a bot for Talk to Bot."
    case .unavailable: "Open Rakazo to start a voice chat."
    }
  }
}
