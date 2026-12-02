// EventKit access shared by the Calendar and Reminders apps. macOS asks for events and reminders
// separately, so each app passes its own entity type.

import EventKit
import Foundation

enum EventKitAccess {
  static func authorized(_ type: EKEntityType) -> Bool {
    let status = EKEventStore.authorizationStatus(for: type)
    if #available(macOS 14.0, *) { return status == .fullAccess }
    return status == .authorized
  }

  static func require(_ type: EKEntityType) throws {
    guard authorized(type) else { throw HelperError.denied }
  }

  static func request(_ type: EKEntityType, store: EKEventStore) throws {
    if authorized(type) { return }
    guard EKEventStore.authorizationStatus(for: type) == .notDetermined else {
      throw HelperError.denied
    }
    let answered = DispatchSemaphore(value: 0)
    var granted = false
    let done: (Bool, Error?) -> Void = { allowed, _ in
      granted = allowed
      answered.signal()
    }
    if #available(macOS 14.0, *) {
      if type == .event {
        store.requestFullAccessToEvents(completion: done)
      } else {
        store.requestFullAccessToReminders(completion: done)
      }
    } else {
      store.requestAccess(to: type, completion: done)
    }
    answered.wait()
    guard granted else { throw HelperError.denied }
  }

  /// The calendar or reminder list `target` names by `idKey` and `accountId`, holding `type`.
  static func container(
    _ target: Input, idKey: String, type: EKEntityType, store: EKEventStore, writable: Bool
  ) throws -> EKCalendar {
    try require(type)
    guard let container = store.calendar(withIdentifier: try field(target, idKey)),
      container.source.sourceIdentifier == (try field(target, "accountId", as: String.self)),
      container.allowedEntityTypes.contains(type == .event ? .event : .reminder),
      !writable || container.allowsContentModifications
    else { throw HelperError.target }
    return container
  }
}
