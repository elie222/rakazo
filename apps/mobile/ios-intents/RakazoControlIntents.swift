import AppIntents
import Foundation

/// The flag the app keeps in the App Group while a voice chat is on, written by
/// modules/rakazo-voice-chat, so the control shows a second press as Hang Up.
enum VoiceChatFlag {
  static let key = "rakazo.voice_chat_active"

  static var active: Bool { BotsSnapshot.defaults?.bool(forKey: key) ?? false }
}

/// The bot the Talk to Bot control calls. None chosen means the bot whose chat was opened last.
@available(iOS 18.0, *)
struct TalkToBotConfiguration: ControlConfigurationIntent {
  static let title: LocalizedStringResource = "Talk to Bot"
  static let isDiscoverable = false

  @Parameter(title: "Bot", description: "Leave empty to use the chat you opened last.")
  var bot: WidgetBotEntity?
}

/// The "Talk to Bot" control's toggle, for Control Center, the Lock Screen and the Action button:
/// on starts a voice chat, off hangs up. It opens the app, which runs it: `startControlVoiceChat`
/// and `endControlVoiceChat` are in RakazoIntents.swift there, and stubs in the widget extension,
/// which cannot reach the app's UIKit code. Compiled into both.
@available(iOS 18.0, *)
struct TalkToBotControlIntent: SetValueIntent {
  static let title: LocalizedStringResource = "Talk to Bot"
  static let description = IntentDescription("Start a voice chat with a bot, or hang up.")
  static let isDiscoverable = false
  static let openAppWhenRun = true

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
      endControlVoiceChat()
    } else {
      try await startControlVoiceChat(bot)
    }
    return .result()
  }
}
