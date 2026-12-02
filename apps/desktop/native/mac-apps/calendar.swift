// Calendar: the event calendars in the Mac's Calendar app, through EventKit.
//
//   access         asks macOS once; denied when the person refused or turned it off
//   calendars      every event calendar
//   events         {target, from, to}: occurrences in that calendar, at most 101
//   create-event   {target, draft}: the new event's identifier

import EventKit
import Foundation

enum CalendarApp {
  static let store = EKEventStore()

  static let commands: [String: Command] = [
    "access": { _ in
      try requestAccess()
      return true
    },
    "calendars": { _ in
      try requireAccess()
      return store.calendars(for: .event).map(calendarInfo)
    },
    "events": { input in
      let calendar = try target(try field(input, "target"))
      let start = try instant(try field(input, "from"))
      let end = try instant(try field(input, "to"))
      let predicate = store.predicateForEvents(withStart: start, end: end, calendars: [calendar])
      let events = store.events(matching: predicate).filter { $0.status != .canceled }
        .sorted { $0.startDate < $1.startDate }
      return Array(events.prefix(101)).map(eventInfo)
    },
    "create-event": { input in
      let calendar = try target(try field(input, "target"), writable: true)
      let draft: Input = try field(input, "draft")
      let timing: Input = try field(draft, "timing")
      let allDay: Bool = try field(timing, "allDay")
      guard let zone = TimeZone(identifier: try field(timing, "timeZone")) else {
        throw HelperError.date
      }
      let event = EKEvent(eventStore: store)
      event.calendar = calendar
      event.title = try field(draft, "title", as: String.self)
      event.location = optionalField(draft, "location", as: String.self)
      event.notes = optionalField(draft, "notes", as: String.self)
      event.timeZone = zone
      event.isAllDay = allDay
      event.startDate = try eventDate(try field(timing, "start"), allDay: allDay, zone: zone)
      event.endDate = try eventDate(try field(timing, "end"), allDay: allDay, zone: zone)
      if let rule = optionalField(draft, "recurrence", as: Input.self) {
        let frequency: EKRecurrenceFrequency
        switch try field(rule, "frequency", as: String.self) {
        case "daily": frequency = .daily
        case "weekly": frequency = .weekly
        default: throw HelperError.date
        }
        let end = optionalField(rule, "count", as: Int.self).map {
          EKRecurrenceEnd(occurrenceCount: $0)
        }
        event.recurrenceRules = [
          EKRecurrenceRule(
            recurrenceWith: frequency, interval: try field(rule, "interval"), end: end)
        ]
      }
      try store.save(event, span: .thisEvent, commit: true)
      return event.calendarItemIdentifier
    },
  ]

  static func authorized() -> Bool {
    let status = EKEventStore.authorizationStatus(for: .event)
    if #available(macOS 14.0, *) { return status == .fullAccess }
    return status == .authorized
  }

  static func requireAccess() throws {
    guard authorized() else { throw HelperError.denied }
  }

  static func requestAccess() throws {
    if authorized() { return }
    guard EKEventStore.authorizationStatus(for: .event) == .notDetermined else {
      throw HelperError.denied
    }
    let answered = DispatchSemaphore(value: 0)
    var granted = false
    let done: (Bool, Error?) -> Void = { allowed, _ in
      granted = allowed
      answered.signal()
    }
    if #available(macOS 14.0, *) {
      store.requestFullAccessToEvents(completion: done)
    } else {
      store.requestAccess(to: .event, completion: done)
    }
    answered.wait()
    guard granted else { throw HelperError.denied }
  }

  static func target(_ target: Input, writable: Bool = false) throws -> EKCalendar {
    try requireAccess()
    guard let calendar = store.calendar(withIdentifier: try field(target, "calendarId")),
      calendar.source.sourceIdentifier == (try field(target, "accountId", as: String.self)),
      calendar.allowedEntityTypes.contains(.event),
      !writable || calendar.allowsContentModifications
    else { throw HelperError.target }
    return calendar
  }

  static func calendarInfo(_ calendar: EKCalendar) -> [String: Any] {
    [
      "source": "device",
      "accountId": calendar.source.sourceIdentifier,
      "calendarId": calendar.calendarIdentifier,
      "accountName": calendar.source.title,
      "name": calendar.title,
      "writable": calendar.allowsContentModifications,
    ]
  }

  static func eventInfo(_ event: EKEvent) -> [String: Any] {
    let zone = event.timeZone ?? .current
    let date: (Date) -> String =
      event.isAllDay
      ? { day($0, zone: zone) }
      : { ISO8601DateFormatter().string(from: $0) }
    var item: [String: Any] = [
      "id": event.calendarItemIdentifier,
      "title": event.title ?? "",
      "start": date(event.startDate),
      "end": date(event.isAllDay ? exclusiveDayEnd(event, zone: zone) : event.endDate),
      "allDay": event.isAllDay,
    ]
    if let timeZone = event.timeZone { item["timeZone"] = timeZone.identifier }
    if event.hasRecurrenceRules || event.isDetached {
      var recurrence: [String: Any] = [
        "seriesId": event.calendarItemExternalIdentifier ?? event.calendarItemIdentifier,
        "exception": event.isDetached,
      ]
      if let originalStart = event.occurrenceDate {
        recurrence["originalStart"] = date(originalStart)
      }
      item["recurrence"] = recurrence
    }
    return item
  }

  /// EventKit round-trips exclusive midnight, but existing events can end within their last day.
  static func exclusiveDayEnd(_ event: EKEvent, zone: TimeZone) -> Date {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = zone
    let endDay = calendar.startOfDay(for: event.endDate)
    if event.endDate == endDay && endDay > calendar.startOfDay(for: event.startDate) {
      return endDay
    }
    return calendar.dateInterval(of: .day, for: event.endDate)?.end ?? event.endDate
  }

  static func instant(_ value: String) throws -> Date {
    let formatter = ISO8601DateFormatter()
    if let date = formatter.date(from: value) { return date }
    formatter.formatOptions.insert(.withFractionalSeconds)
    guard let date = formatter.date(from: value) else { throw HelperError.date }
    return date
  }

  static func dayFormatter(_ zone: TimeZone) -> DateFormatter {
    let formatter = DateFormatter()
    formatter.calendar = Calendar(identifier: .gregorian)
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = zone
    formatter.dateFormat = "yyyy-MM-dd"
    return formatter
  }

  static func day(_ date: Date, zone: TimeZone) -> String {
    dayFormatter(zone).string(from: date)
  }

  static func eventDate(_ value: String, allDay: Bool, zone: TimeZone) throws -> Date {
    guard allDay else { return try instant(value) }
    let formatter = dayFormatter(zone)
    guard let date = formatter.date(from: value), formatter.string(from: date) == value else {
      throw HelperError.date
    }
    return date
  }
}
