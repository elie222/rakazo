/// Shared identifiers for the Talk to Bot control and its App Group / Darwin handoff.
/// Compiled into the RakazoVoiceChat pod, the app target, and the RakazoWidgets extension
/// (plugins/with-app-intents.js copies it to the app and widget targets).
enum VoiceChatControlConstants {
  static let callKey = "rakazo.pending_voice_chat"
  static let hangUpKey = "rakazo.voice_chat_hang_up"
  static let callPosted = "com.rakazo.voice-chat.call"
  static let hangUpPosted = "com.rakazo.voice-chat.hang-up"
  static let activeKey = "rakazo.voice_chat_until"
  static let talkToBotKind = "com.rakazo.control.talk-to-bot"
}
