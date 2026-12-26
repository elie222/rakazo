import AppIntents

struct RakazoShortcuts: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: TalkToBotIntent(),
      phrases: ["Talk to \(\.$bot) in \(.applicationName)", "Talk to a bot in \(.applicationName)"],
      shortTitle: "Talk to Bot",
      systemImageName: "mic.fill")
  }
}
