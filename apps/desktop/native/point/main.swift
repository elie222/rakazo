import AppKit
import ApplicationServices
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)

let ownPid = getppid()
var previousApp: NSRunningApplication?
let maxChain = 8
let maxText = 4000
let maxGuard = 2000

func emit(_ reply: [String: Any]) {
  guard JSONSerialization.isValidJSONObject(reply),
    let data = try? JSONSerialization.data(withJSONObject: reply),
    let line = String(data: data, encoding: .utf8)
  else { return }
  print(line)
}

func screenLocked() -> Bool {
  guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return true }
  return (session["CGSSessionScreenIsLocked"] as? Bool) == true
    || (session["kCGSSessionOnConsoleKey"] as? Bool) == false
}

func attribute<T>(_ element: AXUIElement, _ name: String) -> T? {
  var value: CFTypeRef?
  guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else {
    return nil
  }
  return value as? T
}

func frame(of element: AXUIElement) -> [String: Double]? {
  var position = CGPoint.zero
  var size = CGSize.zero
  guard let positionValue: AXValue = attribute(element, kAXPositionAttribute),
    let sizeValue: AXValue = attribute(element, kAXSizeAttribute),
    AXValueGetType(positionValue) == .cgPoint, AXValueGetType(sizeValue) == .cgSize,
    AXValueGetValue(positionValue, .cgPoint, &position),
    AXValueGetValue(sizeValue, .cgSize, &size)
  else { return nil }
  return [
    "x": Double(position.x), "y": Double(position.y),
    "width": Double(size.width), "height": Double(size.height),
  ]
}

func bounded(_ text: String?) -> String? {
  guard let text, !text.isEmpty else { return nil }
  return String(decoding: text.utf16.prefix(maxText), as: UTF16.self)
}

func isProtected(_ element: AXUIElement) -> Bool {
  guard let role: String = attribute(element, kAXRoleAttribute) else { return true }
  var value: CFTypeRef?
  let result = AXUIElementCopyAttributeValue(element, kAXSubroleAttribute as CFString, &value)
  if result != .success && result != .attributeUnsupported && result != .noValue { return true }
  return (value as? String) == (kAXSecureTextFieldSubrole as String) || role == "AXSecureTextField"
}

func elements(_ element: AXUIElement, _ name: String) -> [AXUIElement]? {
  var value: CFTypeRef?
  switch AXUIElementCopyAttributeValue(element, name as CFString, &value) {
  case .success: return value as? [AXUIElement] ?? []
  case .attributeUnsupported, .noValue, .notImplemented: return []
  default: return nil
  }
}

func guarded(_ pid: pid_t, _ rect: CGRect) -> Bool {
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 0.25)
  guard var stack = elements(app, kAXWindowsAttribute) else { return true }
  var seen = 0
  while let element = stack.popLast() {
    seen += 1
    if seen > maxGuard { return true }
    if let box = frame(of: element),
      !CGRect(x: box["x"]!, y: box["y"]!, width: box["width"]!, height: box["height"]!).intersects(rect)
    {
      continue
    }
    guard !isProtected(element), let children = elements(element, kAXChildrenAttribute) else {
      return true
    }
    stack.append(contentsOf: children)
  }
  return false
}

func describe(_ element: AXUIElement) -> [String: Any] {
  let role: String = attribute(element, kAXRoleAttribute) ?? "AXUnknown"
  var item: [String: Any] = ["role": role]
  if let frame = frame(of: element) { item["frame"] = frame }
  if role == (kAXWindowRole as String) || role == "AXWebArea" { return item }
  if let title: String = attribute(element, kAXTitleAttribute), let text = bounded(title) {
    item["name"] = text
  } else if let label: String = attribute(element, kAXDescriptionAttribute),
    let text = bounded(label)
  {
    item["name"] = text
  }
  if let value: String = attribute(element, kAXValueAttribute), let text = bounded(value) {
    item["value"] = text
  }
  if let help: String = attribute(element, kAXHelpAttribute), let text = bounded(help) {
    item["description"] = text
  }
  return item
}

func overlayCovers(_ pid: pid_t, _ point: CGPoint) -> (covers: Bool, code: Int) {
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 0.25)
  var found: AXUIElement?
  let result = AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &found)
  let code = Int(result.rawValue)
  if result == .noValue { return (false, code) }
  guard result == .success else { return (true, code) }
  guard let found else { return (false, code) }
  guard let box = frame(of: found) else {
    let role: String? = attribute(found, kAXRoleAttribute)
    return (role != (kAXApplicationRole as String), code)
  }
  let shown = CGRect(x: box["x"]!, y: box["y"]!, width: box["width"]!, height: box["height"]!)
  return (shown.contains(point), code)
}

func topWindow(at point: CGPoint) -> (pid: pid_t, bounds: CGRect, title: String?, over: [String: Any]?)? {
  guard
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
      as? [[String: Any]]
  else { return nil }
  var asked: [pid_t: (covers: Bool, code: Int)] = [:]
  for window in list {
    guard let pid = window[kCGWindowOwnerPID as String] as? pid_t, pid != ownPid,
      let layer = window[kCGWindowLayer as String] as? Int,
      let boundsInfo = window[kCGWindowBounds as String] as? NSDictionary,
      let bounds = CGRect(dictionaryRepresentation: boundsInfo),
      bounds.contains(point)
    else { continue }
    let alpha = window[kCGWindowAlpha as String] as? Double ?? 1
    if alpha <= 0.01 { continue }
    var over: [String: Any]?
    if layer > Int(CGWindowLevelForKey(.floatingWindow)) {
      let answer = asked[pid] ?? overlayCovers(pid, point)
      asked[pid] = answer
      if !answer.covers { continue }
      over = [
        "layer": layer, "ax": answer.code,
        "owner": window[kCGWindowOwnerName as String] as? String ?? "",
      ]
    }
    return (pid, bounds, window[kCGWindowName as String] as? String, over)
  }
  return nil
}

func rectInfo(_ rect: CGRect) -> [String: Double] {
  ["x": rect.origin.x, "y": rect.origin.y, "width": rect.width, "height": rect.height]
}

func hit(_ id: Int, _ x: Double, _ y: Double) {
  if screenLocked() { return emit(["id": id, "status": "locked"]) }
  guard AXIsProcessTrusted() else { return emit(["id": id, "status": "denied"]) }
  let point = CGPoint(x: x, y: y)
  guard let window = topWindow(at: point) else { return emit(["id": id, "status": "none"]) }
  if let over = window.over { return emit(["id": id, "status": "ambiguous", "over": over]) }
  let app = NSRunningApplication(processIdentifier: window.pid)
  var reply: [String: Any] = [
    "id": id,
    "status": "ok",
    "window": [
      "pid": Int(window.pid),
      "path": app?.bundleURL?.path ?? "",
      "appId": app?.bundleIdentifier ?? app?.executableURL?.lastPathComponent ?? "",
      "app": app?.localizedName ?? "",
      "title": window.title ?? "",
      "frame": rectInfo(window.bounds),
    ] as [String: Any],
  ]
  let appElement = AXUIElementCreateApplication(window.pid)
  AXUIElementSetMessagingTimeout(appElement, 0.25)
  var found: AXUIElement?
  guard AXUIElementCopyElementAtPosition(appElement, Float(x), Float(y), &found) == .success,
    var element = found
  else {
    reply["status"] = "error"
    return emit(reply)
  }
  var elementPid: pid_t = 0
  AXUIElementGetPid(element, &elementPid)
  if elementPid != window.pid {
    reply["status"] = "error"
    return emit(reply)
  }
  guard let owner: AXUIElement = attribute(element, kAXWindowAttribute),
    let box = frame(of: owner), let wx = box["x"], let wy = box["y"],
    let width = box["width"], let height = box["height"],
    abs(wx - window.bounds.minX) < 2, abs(wy - window.bounds.minY) < 2,
    abs(width - window.bounds.width) < 2, abs(height - window.bounds.height) < 2
  else {
    reply["status"] = "error"
    return emit(reply)
  }
  if let title: String = attribute(owner, kAXTitleAttribute), !title.isEmpty,
    var info = reply["window"] as? [String: Any] {
    info["title"] = bounded(title)
    reply["window"] = info
  }
  var chain: [AXUIElement] = []
  var web: AXUIElement?
  for _ in 0..<64 {
    if isProtected(element) {
      reply["chain"] = [["protected": true]]
      return emit(reply)
    }
    if CFEqual(element, owner) { break }
    let role: String? = attribute(element, kAXRoleAttribute)
    if role == "AXWebArea" && web == nil { web = element }
    if chain.count < maxChain { chain.append(element) }
    guard let parent: AXUIElement = attribute(element, kAXParentAttribute) else { break }
    element = parent
  }
  guard CFEqual(element, owner) else {
    reply["status"] = "error"
    return emit(reply)
  }
  reply["chain"] = chain.map(describe)
  if let web {
    if let title: String = attribute(web, kAXTitleAttribute) { reply["pageTitle"] = String(title.prefix(200)) }
    if let url: URL = attribute(web, "AXURL"), url.absoluteString.utf16.count <= 2048 {
      reply["pageUrl"] = url.absoluteString
    }
  }
  emit(reply)
}

func windows(_ id: Int, _ rect: CGRect) {
  if screenLocked() { return emit(["id": id, "status": "locked"]) }
  guard
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
      as? [[String: Any]]
  else { return emit(["id": id, "status": "error"]) }
  var found: [[String: Any]] = []
  var checked: [pid_t: Bool] = [:]
  let trusted = AXIsProcessTrusted()
  guard list.count <= 512 else { return emit(["id": id, "status": "error"]) }
  for window in list {
    guard let pid = window[kCGWindowOwnerPID as String] as? pid_t, pid != ownPid,
      let boundsInfo = window[kCGWindowBounds as String] as? NSDictionary,
      let bounds = CGRect(dictionaryRepresentation: boundsInfo),
      bounds.intersects(rect)
    else { continue }
    if (window[kCGWindowAlpha as String] as? Double ?? 1) <= 0.01 { continue }
    let app = NSRunningApplication(processIdentifier: pid)
    if trusted && checked[pid] == nil { checked[pid] = guarded(pid, rect) }
    found.append([
      "protected": checked[pid] ?? false,
      "pid": Int(pid),
      "appId": app?.bundleIdentifier ?? app?.executableURL?.lastPathComponent ?? "",
      "app": app?.localizedName ?? "",
      "title": window[kCGWindowName as String] as? String ?? "",
      "frame": rectInfo(bounds),
    ])
  }
  emit(["id": id, "status": "ok", "windows": found])
}

while let line = readLine(strippingNewline: true) {
  guard line.utf8.count <= 4096,
    let data = line.data(using: .utf8),
    let request = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
    let id = request["id"] as? Int,
    let op = request["op"] as? String
  else { continue }
  let number = { (key: String) in (request[key] as? NSNumber)?.doubleValue ?? .nan }
  switch op {
  case "hit":
    let x = number("x")
    let y = number("y")
    guard x.isFinite, y.isFinite else { emit(["id": id, "status": "error"]); continue }
    hit(id, x, y)
  case "windows":
    let rect = CGRect(x: number("x"), y: number("y"), width: number("width"), height: number("height"))
    guard rect.origin.x.isFinite, rect.origin.y.isFinite, rect.width.isFinite, rect.height.isFinite
    else { emit(["id": id, "status": "error"]); continue }
    windows(id, rect)
  case "haptic":
    NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
    emit(["id": id, "status": "ok"])
  case "front":
    let front = NSWorkspace.shared.frontmostApplication
    previousApp = front?.processIdentifier == ownPid ? nil : front
    emit(["id": id, "status": "ok"])
  case "restore":
    if let app = previousApp, !app.isTerminated { app.activate(options: []) }
    previousApp = nil
    emit(["id": id, "status": "ok"])
  default:
    emit(["id": id, "status": "unsupported"])
  }
}
