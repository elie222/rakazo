// Location: the Mac's current position through Location Services. Nothing is cached or kept.
//
//   access    asks macOS once; denied when the person refused or Location Services is off
//   current   one fresh fix: {latitude, longitude, accuracyMeters, capturedAt}

import CoreLocation
import Foundation

enum LocationApp {
  /// A Wi-Fi fix usually takes a few seconds; never hold the request longer than this.
  static let fixTimeout: TimeInterval = 20
  /// The macOS prompt waits on the person; the main process stops the helper after its own limit.
  static let promptTimeout: TimeInterval = 85

  static let commands: [String: Command] = [
    "access": { _ in
      try requestAccess()
      return true
    },
    "current": { _ in
      try requireAccess()
      let location = try currentLocation()
      var fix: [String: Any] = [
        "latitude": location.coordinate.latitude,
        "longitude": location.coordinate.longitude,
        "capturedAt": ISO8601DateFormatter().string(from: location.timestamp),
      ]
      if location.horizontalAccuracy > 0 { fix["accuracyMeters"] = location.horizontalAccuracy }
      return fix
    },
  ]

  final class Delegate: NSObject, CLLocationManagerDelegate {
    var answered = false
    var location: CLLocation?
    var failed = false

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
      if manager.authorizationStatus != .notDetermined { answered = true }
    }

    func locationManager(_: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
      // A negative accuracy marks a coordinate CoreLocation itself calls invalid.
      location = locations.last {
        $0.horizontalAccuracy >= 0 && (-30...1).contains($0.timestamp.timeIntervalSinceNow)
      }
    }

    func locationManager(_: CLLocationManager, didFailWithError error: Error) {
      // An unknown location is temporary: CoreLocation keeps trying until the timeout.
      if (error as? CLError)?.code != .locationUnknown { failed = true }
    }
  }

  static let delegate = Delegate()
  static let manager: CLLocationManager = {
    let manager = CLLocationManager()
    manager.delegate = delegate
    manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
    return manager
  }()

  /// CoreLocation answers on the run loop, so keep it turning until `done` or the deadline.
  static func spin(until done: () -> Bool, timeout: TimeInterval) {
    let deadline = Date().addingTimeInterval(timeout)
    while !done() && Date() < deadline {
      RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.1))
    }
  }

  /// macOS grants location to an app as "always"; it has no separate while-in-use status.
  static func authorized() -> Bool {
    CLLocationManager.locationServicesEnabled() && manager.authorizationStatus == .authorizedAlways
  }

  static func requireAccess() throws {
    guard authorized() else { throw HelperError.denied }
  }

  static func requestAccess() throws {
    if authorized() { return }
    guard CLLocationManager.locationServicesEnabled(),
      manager.authorizationStatus == .notDetermined
    else { throw HelperError.denied }
    manager.requestWhenInUseAuthorization()
    spin(until: { delegate.answered }, timeout: promptTimeout)
    // Unanswered is not refused: the person can still allow it next time.
    if manager.authorizationStatus == .notDetermined { throw HelperError(code: "failed") }
    try requireAccess()
  }

  static func currentLocation() throws -> CLLocation {
    manager.startUpdatingLocation()
    spin(until: { delegate.location != nil || delegate.failed }, timeout: fixTimeout)
    manager.stopUpdatingLocation()
    if delegate.failed && !authorized() { throw HelperError.denied }
    guard let location = delegate.location else { throw HelperError(code: "failed") }
    return location
  }
}
