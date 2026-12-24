// Reminders: the lists in the Mac's Reminders app, through EventKit.
//
//   access              asks macOS once; denied when the person refused or turned it off
//   lists               every reminder list
//   reminders           {target}: incomplete reminders in that list, at most 101
//   reminder            {target, id}: one reminder in that list
//   create-reminder     {target, title, notes?, due?}: the new reminder's identifier
//   complete-reminder   {target, id, title}: the completed reminder's identifier

import EventKit
import Foundation

enum RemindersApp {
  static let store = EKEventStore()

  static let commands: [String: Command] = [
    "access": { _ in
      try EventKitAccess.request(.reminder, store: store)
      return true
    },
    "lists": { _ in
      try EventKitAccess.require(.reminder)
      return store.calendars(for: .reminder).map(listInfo)
    },
    "reminders": { input in
      let list = try target(try field(input, "target"))
      let predicate = store.predicateForIncompleteReminders(
        withDueDateStarting: nil, ending: nil, calendars: [list])
      let fetched = DispatchSemaphore(value: 0)
      var reminders: [EKReminder]?
      store.fetchReminders(matching: predicate) {
        reminders = $0
        fetched.signal()
      }
      fetched.wait()
      guard let reminders else { throw HelperError.target }
      return Array(reminders.prefix(101)).map(reminderInfo)
    },
    "create-reminder": { input in
      let list = try target(try field(input, "target"), writable: true)
      let reminder = EKReminder(eventStore: store)
      reminder.calendar = list
      reminder.title = try field(input, "title", as: String.self)
      reminder.notes = optionalField(input, "notes", as: String.self)
      if let due = optionalField(input, "due", as: Input.self) {
        guard let zone = TimeZone(identifier: try field(due, "timeZone")) else {
          throw HelperError.date
        }
        let date = try CalendarApp.instant(try field(due, "at"))
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        var components = calendar.dateComponents(
          [.year, .month, .day, .hour, .minute, .second, .nanosecond], from: date)
        components.timeZone = zone
        // EventKit has no repeated-hour flag. Pin the requested offset when the
        // named zone would choose the other occurrence of the same wall time.
        if let local = calendar.date(from: components), abs(local.timeIntervalSince(date)) >= 1 {
          components.timeZone = TimeZone(secondsFromGMT: zone.secondsFromGMT(for: date))
        }
        guard let rebuilt = calendar.date(from: components),
          abs(rebuilt.timeIntervalSince(date)) < 0.000_001
        else { throw HelperError.date }
        reminder.dueDateComponents = components
      }
      try store.save(reminder, commit: true)
      return reminder.calendarItemIdentifier
    },
    "reminder": { input in
      reminderInfo(try reminder(input))
    },
    "complete-reminder": { input in
      let reminder = try reminder(input, writable: true)
      let approvedTitle: String = try field(input, "title")
      guard reminder.title == approvedTitle else { throw HelperError.target }
      if !reminder.isCompleted {
        reminder.isCompleted = true
        try store.save(reminder, commit: true)
      }
      return reminder.calendarItemIdentifier
    },
  ]

  static func target(_ target: Input, writable: Bool = false) throws -> EKCalendar {
    try EventKitAccess.container(
      target, idKey: "listId", type: .reminder, store: store, writable: writable)
  }

  /// Looked up by id, so a reminder past the first 101 in its list can still be named and completed.
  static func reminder(_ input: Input, writable: Bool = false) throws -> EKReminder {
    let list = try target(try field(input, "target"), writable: writable)
    guard let reminder = store.calendarItem(withIdentifier: try field(input, "id")) as? EKReminder,
      reminder.calendar.calendarIdentifier == list.calendarIdentifier
    else { throw HelperError.identifier }
    return reminder
  }

  static func listInfo(_ list: EKCalendar) -> [String: Any] {
    [
      "accountId": list.source.sourceIdentifier,
      "listId": list.calendarIdentifier,
      "accountName": list.source.title,
      "name": list.title,
      "writable": list.allowsContentModifications,
    ]
  }

  static func reminderInfo(_ reminder: EKReminder) -> [String: Any] {
    var item: [String: Any] = [
      "id": reminder.calendarItemIdentifier, "title": reminder.title ?? "",
    ]
    if let components = reminder.dueDateComponents {
      var calendar = components.calendar ?? Calendar(identifier: .gregorian)
      calendar.timeZone = components.timeZone ?? .current
      if let date = calendar.date(from: components) {
        item["due"] =
          components.hour == nil
          ? CalendarApp.day(date, zone: calendar.timeZone)
          : ISO8601DateFormatter().string(from: date)
        item["timeZone"] = components.timeZone?.identifier
      }
    }
    return item
  }
}
