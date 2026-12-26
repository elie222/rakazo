import AppIntents
import Foundation

/// Opens a bot's chat and starts listening, the way its complication does. Shortcuts, Siri and the
/// Action button run it.
struct TalkToBotIntent: AppIntent {
  static let title: LocalizedStringResource = "Talk to Bot"
  static let openAppWhenRun = true

  @available(watchOS 26.0, *)
  static var supportedModes: IntentModes { .foreground(.immediate) }

  @Parameter(title: "Bot") var bot: ChatEntity

  init() {}

  @MainActor func perform() async throws -> some IntentResult {
    WatchLaunch.shared.url = WatchShelf.voiceURL(for: bot.chat)
    return .result()
  }
}

/// The Action Button control's intent. It lives in the watch app too, so a press can open it.
/// Without a bot it opens Rakazo and leaves the chat list on screen.
@available(watchOS 26.0, *)
struct TalkToBotControlIntent: AppIntent {
  static let title: LocalizedStringResource = "Talk to Bot"
  static let isDiscoverable = false
  static let openAppWhenRun = true
  static var supportedModes: IntentModes { .foreground(.immediate) }

  @Parameter(title: "Bot") var bot: ChatEntity?

  init() {}

  init(bot: ChatEntity?) { self.bot = bot }

  @MainActor func perform() async throws -> some IntentResult {
    if let bot { WatchLaunch.shared.url = WatchShelf.voiceURL(for: bot.chat) }
    return .result()
  }
}

/// A chat an intent asked the running app to open.
@MainActor @Observable
final class WatchLaunch {
  static let shared = WatchLaunch()
  var url: URL?
}
