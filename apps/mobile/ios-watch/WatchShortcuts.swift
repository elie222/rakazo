import AppIntents
import Foundation

/// Opens a bot's chat and starts listening, the way its complication does. Shortcuts and the
/// Action button run it.
struct TalkToBotIntent: AppIntent {
  static let title: LocalizedStringResource = "Talk to Bot"
  static let openAppWhenRun = true

  @Parameter(title: "Bot") var bot: ChatEntity

  init() {}

  @MainActor func perform() async throws -> some IntentResult {
    WatchLaunch.shared.url = WatchShelf.voiceURL(for: bot.chat)
    return .result()
  }
}

struct AutobotsShortcuts: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: TalkToBotIntent(),
      phrases: ["Talk to \(\.$bot) in \(.applicationName)", "Talk to a bot in \(.applicationName)"],
      shortTitle: "Talk to Bot",
      systemImageName: "mic.fill")
  }
}

/// A chat an intent asked the running app to open.
@MainActor @Observable
final class WatchLaunch {
  static let shared = WatchLaunch()
  var url: URL?
}
