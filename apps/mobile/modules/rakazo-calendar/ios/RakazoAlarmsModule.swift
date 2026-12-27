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

    AsyncFunction("setAlarm") {
      (hour: Int, minute: Int, label: String, account: String) async throws -> String in
      guard #available(iOS 26.1, *) else { throw AlarmsUnavailable() }
      let time = Alarm.Schedule.Relative.Time(hour: hour, minute: minute)
      return try await schedule(
        label, account,
        .alarm(
          schedule: .relative(.init(time: time, repeats: .never)),
          attributes: attributes(label, countdown: false)))
    }

    AsyncFunction("startTimer") {
      (seconds: Int, label: String, account: String) async throws -> String in
      guard #available(iOS 26.1, *) else { throw AlarmsUnavailable() }
      return try await schedule(
        label, account,
        .timer(duration: TimeInterval(seconds), attributes: attributes(label, countdown: true)))
    }

    AsyncFunction("list") { (account: String) throws -> [[String: Any]] in
      guard #available(iOS 26.1, *) else { throw AlarmsUnavailable() }
      let names = try savedNames()
      return try AlarmManager.shared.alarms.compactMap { alarm in
        let id = alarm.id.uuidString
        var entry: [String: Any] = ["id": id]
        if let name = names[id], name["account"] == account { entry["label"] = name["label"] }
        if case .relative(let schedule)? = alarm.schedule {
          entry["hour"] = schedule.time.hour
          entry["minute"] = schedule.time.minute
        } else if let seconds = alarm.countdownDuration?.preAlert {
          entry["seconds"] = Int(seconds)
        } else {
          return nil
        }
        return entry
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
  _ label: String,
  _ account: String,
  _ configuration: AlarmManager.AlarmConfiguration<RakazoAlarmMetadata>
) async throws -> String {
  let id = try await AlarmManager.shared.schedule(id: UUID(), configuration: configuration)
    .id.uuidString
  // The alarm is set, so failing to keep its name must not report otherwise.
  if var names = try? savedNames() {
    names[id] = ["label": label, "account": account]
    UserDefaults.standard.set(names, forKey: namesKey)
  }
  return id
}

private let namesKey = "rakazo.alarmNames"

/// AlarmKit gives alarms back without their names, so the app keeps them until the alarm is gone,
/// each with the account that set it: another account on this phone must not read them.
@available(iOS 26.1, *)
private func savedNames() throws -> [String: [String: String]] {
  let saved =
    UserDefaults.standard.dictionary(forKey: namesKey) as? [String: [String: String]] ?? [:]
  let set = Set(try AlarmManager.shared.alarms.map(\.id.uuidString))
  let names = saved.filter { set.contains($0.key) }
  if names.count < saved.count { UserDefaults.standard.set(names, forKey: namesKey) }
  return names
}
