import CoreLocation
import UIKit
import UserNotifications

/// One local reminder per phone. The notification center owns the region after a single fix.
final class PlaceReminder: NSObject, CLLocationManagerDelegate {
  static let shared = PlaceReminder()
  private let identifier = "rakazo.place-reminder"
  private let center = UNUserNotificationCenter.current()
  private var manager: CLLocationManager?
  private var completion: ((String) -> Void)?
  private var content: UNMutableNotificationContent?
  private var onEntry = false
  private var locating = false
  private var adding = false

  func pending(_ reply: @escaping (Bool) -> Void) {
    if manager != nil { return reply(true) }
    let id = identifier
    center.getPendingNotificationRequests { requests in
      reply(requests.contains { $0.identifier == id })
    }
  }

  func cancel() {
    // If add is in flight, remove the request again once the notification center accepts it.
    if adding {
      completion?("cancelled")
      completion = nil
    } else {
      finish("cancelled")
    }
    center.removePendingNotificationRequests(withIdentifiers: [identifier])
    center.removeDeliveredNotifications(withIdentifiers: [identifier])
  }

  func schedule(onEntry: Bool, body: String, data: [String: String], reply: @escaping (String) -> Void) {
    guard manager == nil, UIApplication.shared.applicationState != .background,
          CLLocationManager.isMonitoringAvailable(for: CLCircularRegion.self) else {
      return reply("unavailable")
    }
    let content = UNMutableNotificationContent()
    content.body = body
    content.sound = .default
    content.userInfo = data
    content.userInfo["deliveryId"] = UUID().uuidString
    self.content = content
    self.onEntry = onEntry
    completion = reply
    let manager = CLLocationManager()
    self.manager = manager
    manager.desiredAccuracy = kCLLocationAccuracyNearestTenMeters
    manager.delegate = self
    // Setting the delegate delivers the initial authorization status, even on a later visit.
    if manager.authorizationStatus == .notDetermined { manager.requestWhenInUseAuthorization() }
  }

  func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
    guard manager === self.manager else { return }
    switch manager.authorizationStatus {
    case .notDetermined: return
    case .authorizedAlways, .authorizedWhenInUse:
      guard manager.accuracyAuthorization == .fullAccuracy else { return finish("denied") }
      if !locating {
        locating = true
        manager.requestLocation()
      }
    default: finish("denied")
    }
  }

  func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
    if manager === self.manager { finish("unavailable") }
  }

  func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    guard manager === self.manager, let content else { return }
    guard UIApplication.shared.applicationState != .background,
          let fix = locations.last, abs(fix.timestamp.timeIntervalSinceNow) < 30,
          (0...100).contains(fix.horizontalAccuracy) else { return finish("unavailable") }
    manager.delegate = nil
    let region = CLCircularRegion(center: fix.coordinate, radius: 200, identifier: identifier)
    region.notifyOnEntry = onEntry
    region.notifyOnExit = !onEntry
    let trigger = UNLocationNotificationTrigger(region: region, repeats: false)
    let request = UNNotificationRequest(identifier: identifier, content: content, trigger: trigger)
    adding = true
    center.add(request) { error in
      DispatchQueue.main.async {
        self.adding = false
        if self.completion == nil { return self.cancel() }
        self.finish(error == nil ? "saved" : "unavailable")
      }
    }
  }

  private func finish(_ result: String) {
    manager?.delegate = nil
    manager?.stopUpdatingLocation()
    manager = nil
    locating = false
    content = nil
    let reply = completion
    completion = nil
    reply?(result)
  }
}
