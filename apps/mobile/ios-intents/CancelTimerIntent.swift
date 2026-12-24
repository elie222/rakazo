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
    guard let id = UUID(uuidString: timer) else { return .result() }
    let alarms = AlarmManager.shared
    let ringing = try alarms.alarms.contains { $0.id == id && $0.state == .alerting }
    if ringing { try alarms.stop(id: id) } else { try alarms.cancel(id: id) }
    return .result()
  }
}
