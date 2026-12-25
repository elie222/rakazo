import AlarmKit
import AppIntents
import Foundation

/// The Cancel button on a timer's countdown. It runs in the app, without opening it. Compiled into
/// the app and the widget extension.
@available(iOS 26.1, *)
struct CancelTimerIntent: LiveActivityIntent {
  static let title: LocalizedStringResource = "Cancel Timer"
  static let isDiscoverable = false

  @Parameter(title: "Timer") var timer: String

  init() {}

  init(timer: UUID) {
    self.timer = timer.uuidString
  }

  func perform() async throws -> some IntentResult {
    if let id = UUID(uuidString: timer) { try AlarmManager.shared.cancel(id: id) }
    return .result()
  }
}
