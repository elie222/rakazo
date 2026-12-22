import AppKit
import ApplicationServices

private struct Control {
  let node: AXUIElement
  let role: String
  let label: String
  let box: [String: Double]
}

// Never read field values or event characters. Retain AX identities, not coordinates
// to click later. A dismissed menu may leave a readable but detached AX element.
private func controls(_ root: AXUIElement) -> [Control]? {
  var stack = [root]
  var result = [Control]()
  var seen = 0
  while let node = stack.popLast() {
    seen += 1
    guard seen <= maxGuard else { return nil }
    guard let role: String = attribute(node, kAXRoleAttribute) else { return nil }
    if ["AXButton", "AXMenuButton", "AXPopUpButton", "AXMenuItem", "AXCheckBox", "AXRadioButton"].contains(role),
      let box = frame(of: node) {
      let title: String? = attribute(node, kAXTitleAttribute)
      let detail: String? = attribute(node, kAXDescriptionAttribute)
      if let label = [title, detail].compactMap({ $0 }).first(where: { !$0.isEmpty }) {
        result.append(Control(node: node, role: role, label: label, box: box))
      }
    }
    guard let children = elements(node, kAXChildrenAttribute) else { return nil }
    stack.append(contentsOf: children)
  }
  return result
}

func runControl(_ pid: pid_t, _ number: CGWindowID) -> Never {
  guard pid > 0, pid != ownPid, AXIsProcessTrusted(), !screenLocked(),
    let app = NSRunningApplication(processIdentifier: pid),
    let root = liveWindow(pid, number), let bounds = frame(of: root) else { exit(1) }
  let application = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(application, 0.15)
  NSApplication.shared.setActivationPolicy(.accessory)
  var activity = WindowActivity(pid: pid, window: number)
  let events: NSEvent.EventTypeMask = [.keyDown, .flagsChanged, .leftMouseDown, .rightMouseDown,
    .otherMouseDown, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .scrollWheel]
  guard let monitor = NSEvent.addGlobalMonitorForEvents(matching: events, handler: { event in
    if event.type == .keyDown || event.type == .flagsChanged {
      guard app.isActive else { return }
      let focused: AXUIElement? = attribute(application, kAXFocusedWindowAttribute)
      activity.keyboard(active: true, focusedTarget: focused.map { CFEqual(root, $0) })
    } else if let location = event.cgEvent?.location, let top = topWindow(at: location) {
      activity.pointer(owner: top.pid, number: top.number, floating: top.over != nil)
    } else { activity.pointer(owner: nil, number: nil, floating: false) }
  }) else { exit(1) }
  func valid() -> Bool {
    guard !activity.interrupted, !app.isTerminated, !screenLocked(),
      let current = liveWindow(pid, number), CFEqual(current, root), frame(of: root) == bounds
    else { return false }
    return true
  }
  func drain() -> Bool {
    while let event = NSApp.nextEvent(matching: .any, until: .distantPast, inMode: .default, dequeue: true) {
      NSApp.sendEvent(event)
    }
    return valid()
  }
  var nonce: String?
  var bot = "Rakazo"
  var original: [Control]?
  var approved = false
  var approvedAt: TimeInterval = 0
  var focused: AXUIElement?
  func sameControls() -> Bool {
    guard let original, let current = controls(root), original.count == current.count else { return false }
    return zip(original, current).allSatisfy { a, b in
      CFEqual(a.node, b.node) && a.role == b.role && a.label == b.label && a.box == b.box
    }
  }
  func handle(_ request: [String: Any]) -> String {
    guard let key = request["nonce"] as? String, let step = request["step"] as? String,
      drain() else { return "stale" }
    if step == "begin", nonce == nil {
      nonce = key
      if let name = request["bot"] as? String {
        let clean = name.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) }
        if !clean.isEmpty { bot = String(clean.prefix(32)) }
      }
      original = controls(root)
      focused = attribute(application, kAXFocusedUIElementAttribute)
      return drain() ? "ok" : "stale"
    }
    guard nonce == key else { return "stale" }
    if step == "approve", !approved, let name = app.localizedName {
      guard sameControls(), drain(),
        let focusedWindow: AXUIElement = attribute(application, kAXFocusedWindowAttribute),
        CFEqual(focusedWindow, root) else { return "stale" }
      approved = allowForeground(bot: bot, target: name, valid: valid)
      approvedAt = ProcessInfo.processInfo.systemUptime
      if !approved { nonce = nil }
      return approved ? "ok" : "denied"
    }
    nonce = nil
    if step == "fill" { return drain() ? "ok" : "stale" }
    if step == "commit" {
      let now: AXUIElement? = attribute(application, kAXFocusedUIElementAttribute)
      guard approved, sameControls(), drain(), ProcessInfo.processInfo.systemUptime - approvedAt < 3,
        let focusedWindow: AXUIElement = attribute(application, kAXFocusedWindowAttribute),
        CFEqual(focusedWindow, root), focused == now else { return "stale" }
      return "ok"
    }
    guard step == "press", let role = request["role"] as? String,
      let label = request["label"] as? String else { return "stale" }
    func unique(_ items: [Control]?) -> Control? {
      let matches = items?.filter { $0.role == role && $0.label == label }
      return matches?.count == 1 ? matches?.first : nil
    }
    guard let before = unique(original), let current = unique(controls(root)),
      CFEqual(before.node, current.node), before.box == current.box,
      let owner: AXUIElement = attribute(current.node, kAXWindowAttribute), CFEqual(owner, root),
      let enabled: Bool = attribute(current.node, kAXEnabledAttribute), enabled,
      drain() else { return "element_outside_target_window" }
    let box = current.box
    let point = CGPoint(x: box["x"]! + box["width"]!/2, y: box["y"]! + box["height"]!/2)
    guard AXUIElementPerformAction(current.node, kAXPressAction as CFString) == .success
    else { return "uncertain" }
    if let top = topWindow(at: point), top.bounds.contains(point),
      activity.canShowPointer(owner: top.pid, number: top.number, covered: top.over != nil) {
      showPress(bot: bot, at: point)
    }
    return "ok"
  }
  DispatchQueue.global().async {
    while let line = readLine() {
      guard line.utf8.count < 4096, let request = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
        let id = request["id"] as? Int else { exit(1) }
      DispatchQueue.main.sync { emit(["id": id, "status": handle(request)]) }
    }
    exit(0)
  }
  withExtendedLifetime(monitor) { NSApp.run() }
  exit(0)
}
