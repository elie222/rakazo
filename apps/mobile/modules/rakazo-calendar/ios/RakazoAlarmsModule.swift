import AlarmKit
import ExpoModulesCore
import SwiftUI

/// Alarms and timers bots set. AlarmKit rings them itself, even in silent mode or with the app
/// closed. The app requires iOS 26.1 for them, the first version with a system stop button.
public final class RakazoAlarmsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("RakazoAlarms")

    /// Asks the first time only. Nil when this iOS version has no alarms for apps.
    AsyncFunction("authorize") { () async throws -> Bool? in
      guard #available(iOS 26.1, *) else { return nil }
      return try await AlarmManager.shared.requestAuthorization() == .authorized
    }

    AsyncFunction("setAlarm") { (hour: Int, minute: Int, label: String) async throws -> String in
      guard #available(iOS 26.1, *) else { throw AlarmsUnavailable() }
      let time = Alarm.Schedule.Relative.Time(hour: hour, minute: minute)
      return try await schedule(
        .alarm(
          schedule: .relative(.init(time: time, repeats: .never)),
          attributes: attributes(label, countdown: false)))
    }

    AsyncFunction("startTimer") { (seconds: Int, label: String) async throws -> String in
      guard #available(iOS 26.1, *) else { throw AlarmsUnavailable() }
      return try await schedule(
        .timer(duration: TimeInterval(seconds), attributes: attributes(label, countdown: true)))
    }

    AsyncFunction("list") { () throws -> [[String: Any]] in
      guard #available(iOS 26.1, *) else { throw AlarmsUnavailable() }
      return try AlarmManager.shared.alarms.compactMap { alarm in
        let id = alarm.id.uuidString
        if case .relative(let schedule)? = alarm.schedule {
          return ["id": id, "hour": schedule.time.hour, "minute": schedule.time.minute]
        }
        guard let seconds = alarm.countdownDuration?.preAlert else { return nil }
        return ["id": id, "seconds": Int(seconds)]
      }
    }

    AsyncFunction("cancel") { (id: String) throws in
      guard #available(iOS 26.1, *), let id = UUID(uuidString: id) else { throw AlarmsUnavailable() }
      let alarms = AlarmManager.shared
      let ringing = try alarms.alarms.contains { $0.id == id && $0.state == .alerting }
      if ringing { try alarms.stop(id: id) } else { try alarms.cancel(id: id) }
    }
  }
}

private struct AlarmsUnavailable: Error {}

/// Names the timer's Live Activity. TimerLiveActivity.swift declares the same type for the widget.
@available(iOS 26.1, *)
struct RakazoAlarmMetadata: AlarmMetadata {}

@available(iOS 26.1, *)
private func attributes(_ label: String, countdown: Bool) -> AlarmAttributes<RakazoAlarmMetadata> {
  AlarmAttributes(
    presentation: AlarmPresentation(
      alert: .init(title: "\(label)"),
      countdown: countdown ? .init(title: "\(label)", pauseButton: nil) : nil),
    metadata: RakazoAlarmMetadata(),
    tintColor: .blue)
}

@available(iOS 26.1, *)
private func schedule(
  _ configuration: AlarmManager.AlarmConfiguration<RakazoAlarmMetadata>
) async throws -> String {
  try await AlarmManager.shared.schedule(id: UUID(), configuration: configuration).id.uuidString
}
